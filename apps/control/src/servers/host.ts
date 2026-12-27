import { AppError } from "@nearzero/shared";
import { recordAudit } from "../audit/audit.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { isOurId } from "../projects/objects.ts";
import { hostRunnerView, type RunnerView } from "../runners/records.ts";
import { hostTakesServices } from "../services/placement.ts";
import type { ControlServices } from "../services.ts";
import { workspaceMayUseHost } from "../workspaces/workspaces.ts";
import { HOST_NAME } from "./targets.ts";

/**
 * The Nearzero host as a deploy target (spec 24 G3, spec 58): for instance administrators and
 * the workspaces they allow, where members reach it when it is among the servers they were given
 * (32.11). Everyone else is never offered it. New services go there only while an instance
 * administrator lets them; the ones already there keep deploying either way.
 */

export interface HostView {
  id: "host";
  name: string;
  /** Whether people in the active workspace may deploy to it. */
  available: boolean;
  /** Whether new services can go there right now (spec 58). */
  takesServices: boolean;
  runner: Pick<RunnerView, "state" | "version" | "message" | "updateNeeded"> & Partial<RunnerView>;
  /** Whether the person may read its containers, logs, metrics and router files. */
  canManage: boolean;
}

export async function hostView(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<HostView> {
  const decision = actor.access.decide("host.use");
  if (!decision.allowed) {
    // A member of a workspace that may use the host, who wasn't given it, is told what any
    // server they can't see answers (32.11).
    throw new AppError(
      "not_found",
      decision.hide ? decision.message : "The Nearzero host isn't available to this workspace.",
    );
  }
  const available = true;
  const canManage = actor.access.can("host.manage");
  const runner = await hostRunnerView(services);
  return {
    id: "host",
    name: HOST_NAME,
    available,
    takesServices: await hostTakesServices(services.db),
    canManage,
    runner: canManage
      ? runner
      : {
          state: runner.state,
          version: runner.version,
          message: runner.message,
          updateNeeded: runner.updateNeeded,
        },
  };
}

export interface HostAllowance {
  workspaceId: string;
  name: string;
  slug: string;
  /**
   * Who owns it, so workspaces of the same name (every personal one is "My Workspace") can be
   * told apart (B3-23): their name, or their email without one.
   */
  owner: string | null;
  /** The first workspace's people are instance administrators; it is always allowed. */
  first: boolean;
  allowed: boolean;
  allowedAt: string | null;
}

export async function listHostAllowances(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<HostAllowance[]> {
  await actor.access.require("host.manage");
  const [rows, first] = await Promise.all([
    services.db
      .selectFrom("workspace as w")
      .leftJoin("host_allowed_workspace as h", "h.workspace_id", "w.id")
      .leftJoin("membership as m", (join) =>
        join.onRef("m.workspace_id", "=", "w.id").on("m.role", "=", "owner"),
      )
      .leftJoin("person as p", "p.id", "m.person_id")
      .select([
        "w.id",
        "w.name",
        "w.slug",
        "h.allowed_at",
        "p.email",
        "p.first_name",
        "p.last_name",
      ])
      .orderBy("w.name")
      .orderBy("p.email")
      .execute(),
    services.db.selectFrom("install_state").select("first_workspace_id").executeTakeFirst(),
  ]);
  return rows.map((row) => {
    const isFirst = row.id === first?.first_workspace_id;
    const fullName = [row.first_name, row.last_name].filter(Boolean).join(" ").trim();
    return {
      workspaceId: row.id,
      name: row.name,
      slug: row.slug,
      owner: fullName ? `${fullName} (${row.email})` : (row.email ?? null),
      first: isFirst,
      allowed: isFirst || row.allowed_at !== null,
      allowedAt: row.allowed_at?.toISOString() ?? null,
    };
  });
}

/**
 * Lets new services go on the Nearzero host, or stops that (spec 58.1). Turning it on also
 * allows the workspace the administrator is in, since a push there deploys for the workspace and
 * not for them.
 */
export async function setHostDeploys(
  services: ControlServices,
  actor: WorkspaceActor,
  on: boolean,
): Promise<void> {
  await actor.access.require("host.manage");
  if (on && !(await workspaceMayUseHost(services.db, actor.workspace.id))) {
    await setHostAllowance(services, actor, actor.workspace.id, true);
  }
  const changed = await services.db
    .updateTable("install_state")
    .set({ host_deploys: on })
    .where("host_deploys", "!=", on)
    .returning("singleton")
    .executeTakeFirst();
  if (!changed) return;
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: on ? "host.deploys-on" : "host.deploys-off",
    workspaceId: actor.workspace.id,
  });
}

export async function setHostAllowance(
  services: ControlServices,
  actor: WorkspaceActor,
  workspaceId: string,
  allowed: boolean,
): Promise<void> {
  await actor.access.require("host.manage");
  const workspace =
    isOurId(workspaceId) &&
    (await services.db
      .selectFrom("workspace")
      .select(["id", "name"])
      .where("id", "=", workspaceId)
      .executeTakeFirst());
  if (!workspace) throw new AppError("not_found", "There's no such workspace on this Nearzero.");
  if (allowed) {
    await services.db
      .insertInto("host_allowed_workspace")
      .values({ workspace_id: workspaceId, allowed_by: actor.personId })
      .onConflict((conflict) => conflict.column("workspace_id").doNothing())
      .execute();
  } else {
    await services.db
      .deleteFrom("host_allowed_workspace")
      .where("workspace_id", "=", workspaceId)
      .execute();
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: allowed ? "host.workspace-allowed" : "host.workspace-disallowed",
    workspaceId,
    target: { kind: "workspace", id: workspaceId },
    details: { name: workspace.name },
  });
}
