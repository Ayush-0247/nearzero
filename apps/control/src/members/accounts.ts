import { AppError, type Role } from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { passwordResetNotice } from "../email/messages.ts";
import { addressMailRoute } from "../email/transport.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { displayName, splitFullName } from "../identity/names.ts";
import { getPerson, type PersonRow } from "../identity/people.ts";
import { replacePassword } from "../identity/replace-password.ts";
import type { ControlServices } from "../services.ts";
import { firstWorkspaceId } from "../workspaces/workspaces.ts";

/**
 * Other people's accounts (spec 60): who may change one, the password and name an administrator
 * gives, and bringing back the account of someone who was removed.
 *
 * An account belongs to a person, not to a workspace, so changing it reaches everything they
 * use. Whoever changes it must therefore stand above them here, and above them among the
 * server's administrators; a new password, which could be used to sign in as them, also needs
 * that in every other workspace they use.
 */

/** Owners stand above everyone else; admins above plain members. */
export function outranks(actor: Role | null, target: Role): boolean {
  return (actor === "owner" && target !== "owner") || (actor === "admin" && target === "member");
}

/** Everyone's role in the first workspace, whose owner and admins administer the server. */
export async function serverRoles(
  db: Db,
  personIds: readonly string[],
): Promise<Map<string, Role>> {
  const first = await firstWorkspaceId(db);
  if (first === null || personIds.length === 0) return new Map();
  const rows = await db
    .selectFrom("membership")
    .select(["person_id", "role"])
    .where("workspace_id", "=", first)
    .where("person_id", "in", [...new Set(personIds)])
    .execute();
  return new Map(rows.map((row) => [row.person_id, row.role]));
}

/** Whether the actor's place on the server lets them change this person's account. */
export function mayChangeAccount(
  roles: ReadonlyMap<string, Role>,
  actorId: string,
  personId: string,
): boolean {
  const target = roles.get(personId);
  return target === undefined || outranks(roles.get(actorId) ?? null, target);
}

/** Refuses a change to the account of someone who administers the server, unless you own it. */
export async function requireAccountReach(
  db: Db,
  actor: WorkspaceActor,
  personId: string,
): Promise<void> {
  const roles = await serverRoles(db, [actor.personId, personId]);
  if (!mayChangeAccount(roles, actor.personId, personId)) {
    throw new AppError(
      "forbidden",
      "They administer this server, so only the owner of its first workspace can change their account.",
    );
  }
}

/**
 * The other workspaces an account is used in: every one it belongs to, besides `exceptId`,
 * except its own "My Workspace" while that is still empty and nobody else is in it. Each account
 * is made with one of those, so it says nothing about whether the account is in use.
 */
export async function usedWorkspaces(
  db: Db,
  personId: string,
  exceptId: string,
): Promise<{ id: string; role: Role }[]> {
  return (await usedWorkspacesOf(db, [personId], exceptId)).get(personId) ?? [];
}

/** The same for several people at once. */
async function usedWorkspacesOf(
  db: Db,
  personIds: readonly string[],
  exceptId: string,
): Promise<Map<string, { id: string; role: Role }[]>> {
  const out = new Map<string, { id: string; role: Role }[]>();
  if (personIds.length === 0) return out;
  const first = await firstWorkspaceId(db);
  const inIt = (table: string) =>
    sql`exists (select 1 from ${sql.table(table)} x where x.workspace_id = w.id)`;
  const rows = await db
    .selectFrom("membership as m")
    .innerJoin("workspace as w", "w.id", "m.workspace_id")
    .select(["m.person_id", "w.id", "m.role"])
    .where("m.person_id", "in", [...personIds])
    .where("w.id", "!=", exceptId)
    .where(
      sql<boolean>`not (
        w.is_personal
        and w.id is distinct from ${first}::uuid
        and not exists (
          select 1 from membership o where o.workspace_id = w.id and o.person_id <> m.person_id
        )
        and not (${sql.join(THINGS_OF_A_WORKSPACE.map(inIt), sql` or `)})
      )`,
    )
    .execute();
  for (const { person_id, id, role } of rows) {
    const list = out.get(person_id);
    if (list) list.push({ id, role });
    else out.set(person_id, [{ id, role }]);
  }
  return out;
}

/**
 * Which of these people use, besides this workspace, only workspaces where the viewer is above
 * them: a new password reaches all of them (spec 60.4).
 */
export async function aboveEverywhere(
  db: Db,
  actor: Pick<WorkspaceActor, "personId" | "workspace">,
  personIds: readonly string[],
): Promise<Set<string>> {
  const used = await usedWorkspacesOf(db, personIds, actor.workspace.id);
  const ids = [...new Set([...used.values()].flat().map((workspace) => workspace.id))];
  const mine =
    ids.length === 0
      ? []
      : await db
          .selectFrom("membership")
          .select(["workspace_id", "role"])
          .where("person_id", "=", actor.personId)
          .where("workspace_id", "in", ids)
          .execute();
  const roles = new Map(mine.map((row) => [row.workspace_id, row.role]));
  return new Set(
    personIds.filter((id) =>
      (used.get(id) ?? []).every((other) => outranks(roles.get(other.id) ?? null, other.role)),
    ),
  );
}

/** What makes a workspace more than an empty one: things someone made or connected in it. */
const THINGS_OF_A_WORKSPACE = [
  "project",
  "server",
  "git_provider",
  "ssh_key",
  "dns_zone",
  "backup_destination",
  "notification_channel",
  "workspace_secret",
  "workspace_email",
  "sso_connection",
  "agent_session",
] as const;

/** Someone's place in this workspace, as targetMembership (members.ts) reads it. */
interface Target {
  id: string;
  email: string;
  role: Role;
  first_name: string | null;
  last_name: string | null;
}

/** Gives a member a new password, for someone who forgot theirs (spec 60.3). */
export async function resetPassword(
  services: ControlServices,
  actor: WorkspaceActor,
  target: Target,
  password: string,
): Promise<{ sessionsEnded: number }> {
  const { db, log } = services;
  if (target.id === actor.personId) {
    throw new AppError("forbidden", "Change your own password in Profile.");
  }
  if (target.role === "owner") {
    throw new AppError(
      "forbidden",
      "The workspace owner's password can't be reset here. They can run sudo nearzero reset-password on the server.",
    );
  }
  if (!outranks(actor.role, target.role)) {
    throw new AppError(
      "forbidden",
      "Only the workspace owner can reset an admin's password. Ask the owner to do it.",
    );
  }
  await requireAccountReach(db, actor, target.id);
  if (!(await aboveEverywhere(db, actor, [target.id])).has(target.id)) {
    throw new AppError(
      "forbidden",
      "They also use a workspace you don't manage, so their password isn't yours to reset. They can change it in Profile, or someone with access to the server can run sudo nearzero reset-password.",
    );
  }
  const hash = await services.passwords.hash(password);
  const sessionsEnded = await db
    .transaction()
    .execute((trx) => replacePassword(trx, { id: target.id, email: target.email }, hash));
  await recordAudit(db, log, auditActor(actor), {
    action: "person.password-reset",
    workspaceId: actor.workspace.id,
    target: { kind: "person", id: target.id },
    details: { email: target.email, sessionsEnded },
  });
  const route = addressMailRoute(services);
  if (route) {
    const by = displayName(await getPerson(db, actor.personId));
    void route
      .send(passwordResetNotice({ to: target.email, by }))
      .then((result) => {
        if (!result.sent) log.warn("password reset notice not sent", { reason: result.reason });
      })
      .catch((error: unknown) => log.warn("password reset notice not sent", { error }));
  }
  return { sessionsEnded };
}

/** Gives a member a name, or corrects it (spec 60.2). They can change it in Profile. */
export async function setName(
  services: ControlServices,
  actor: WorkspaceActor,
  target: Target,
  name: string,
): Promise<{ name: string }> {
  const { db, log } = services;
  if (target.id === actor.personId) {
    throw new AppError("forbidden", "Change your own name in Profile.");
  }
  if (!outranks(actor.role, target.role)) {
    throw new AppError(
      "forbidden",
      target.role === "owner"
        ? "The workspace owner's name can't be changed here. They can change it in Profile."
        : "Only the workspace owner can change an admin's name. Ask the owner to do it.",
    );
  }
  await requireAccountReach(db, actor, target.id);
  const { firstName, lastName } = splitFullName(name);
  await db
    .updateTable("person")
    .set({
      first_name: firstName,
      last_name: lastName || null,
      // Nothing is left to ask on their first sign-in once they have a name.
      onboarding_completed_at: sql<Date | null>`case when onboarding_step = 'name' then now() else onboarding_completed_at end`,
      onboarding_step: sql<PersonRow["onboarding_step"]>`nullif(onboarding_step, 'name')`,
      updated_at: new Date(),
    })
    .where("id", "=", target.id)
    .execute();
  await recordAudit(db, log, auditActor(actor), {
    action: "person.name-set",
    workspaceId: actor.workspace.id,
    target: { kind: "person", id: target.id },
    details: { email: target.email, from: displayName(target), to: name },
  });
  return { name };
}

/**
 * Brings back the account of someone who was removed and is in no other workspace (spec 60.1),
 * as if it were new: the password just chosen, no two-factor sign-in, no link to an identity
 * provider and no session from before. Their name stays unless a new one was given. Run inside a
 * transaction, with the person's row locked.
 */
export async function bringBack(
  trx: Db,
  person: PersonRow,
  input: { passwordHash: string; name: string | null },
): Promise<void> {
  const named = input.name ? splitFullName(input.name) : null;
  const hasName = named !== null || Boolean(person.first_name?.trim());
  await trx
    .updateTable("person")
    .set({
      email_verified_at: sql<Date>`now()`,
      ...(named ? { first_name: named.firstName, last_name: named.lastName || null } : {}),
      onboarding_step: hasName ? null : "name",
      onboarding_completed_at: hasName ? sql<Date>`now()` : null,
    })
    .where("id", "=", person.id)
    .execute();
  for (const table of [
    "two_factor",
    "two_factor_backup_code",
    "email_confirmation",
    "sso_identity",
  ] as const) {
    await trx.deleteFrom(table).where("person_id", "=", person.id).execute();
  }
  await replacePassword(trx, { id: person.id, email: person.email }, input.passwordHash);
}
