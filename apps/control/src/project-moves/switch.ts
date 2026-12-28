import { randomUUID } from "node:crypto";
import { AppError, certificateCovers, isDatabaseKind, type ServiceKind } from "@nearzero/shared";
import { sql } from "kysely";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { recordAudit } from "../audit/audit.ts";
import { nextRunFor, serverTimeZone } from "../backups/schedules.ts";
import type { Db } from "../db/database.ts";
import { portConflicts } from "../deploys/pipeline.ts";
import { describeTarget } from "../domains/addresses.ts";
import { keyContext } from "../domains/certificates.ts";
import { pruneScopes } from "../projects/scope.ts";
import { targetOf } from "../runners/hub.ts";
import { allocatePublicPort } from "../services/placement.ts";
import type { ControlServices } from "../services.ts";
import { privateKeyContext } from "../ssh-keys/keys.ts";
import { membershipRole } from "../workspaces/workspaces.ts";
import type { CodeAfterMove } from "./code.ts";
import { noteIn } from "./store.ts";

/**
 * The moment a project changes workspace (spec 55.4): one transaction gives the project, its
 * environments and services, their records, and every server and SSH key that comes along to the
 * new workspace. Either all of it is there afterwards or nothing changed. What the person has to
 * know, both audit logs' entries and what is left to publish are written with it, so whatever
 * stops Nearzero a moment later, none of that is lost.
 */

export class MoveCancelled extends Error {}

/** What a deployment of before the move says it ran on, for people of the new workspace. */
export const FORMER_SERVER = "a server of another workspace";

export interface SwitchItem {
  serviceId: string;
  kind: ServiceKind;
  name: string;
  appName: string;
  copies: boolean;
  fromServerId: string | null;
  toServerId: string | null;
}

export interface SwitchInput {
  moveId: string;
  projectId: string;
  projectName: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
  /** Who moves it: an owner or admin of both, checked again here. */
  personId: string;
  items: readonly SwitchItem[];
  code: ReadonlyMap<string, CodeAfterMove>;
  bring: readonly { serverId: string; keyId: string }[];
  destinationId: string | null;
}

export async function switchWorkspace(
  services: ControlServices,
  input: SwitchInput,
): Promise<void> {
  const { from, to } = input;
  // Names are looked up, so this is asked before anything is locked.
  const addresses = new Map<string, string | null>();
  for (const item of input.items) {
    if (!item.copies || !item.toServerId || addresses.has(item.toServerId)) continue;
    addresses.set(item.toServerId, (await describeTarget(services, item.toServerId))?.ipv4 ?? null);
  }
  await services.db.transaction().execute(async (trx) => {
    await sql`set constraints all deferred`.execute(trx);
    const serverIds = [
      ...new Set(
        input.items.flatMap((item) => [item.fromServerId, item.toServerId]).filter(isString),
      ),
    ].sort();
    const servers =
      serverIds.length === 0
        ? []
        : await trx
            .selectFrom("server")
            .select(["id", "workspace_id", "name", "address", "port", "ssh_key_id"])
            .where("id", "in", serverIds)
            .orderBy("id")
            .forUpdate()
            .execute();
    const move = await trx
      .selectFrom("project_move")
      .select(["state", "switched_at", "cancel_requested_at", "error"])
      .where("id", "=", input.moveId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (move.cancel_requested_at) throw new MoveCancelled();
    if (move.state !== "running" || move.switched_at || move.error !== null) {
      throw new AppError("conflict", "This move is over.");
    }
    await checkStill(trx, input, servers);

    const ids = input.items.map((item) => item.serviceId);
    const notes: string[] = [];
    const environments = (
      await trx
        .selectFrom("environment")
        .select("id")
        .where("project_id", "=", input.projectId)
        .execute()
    ).map((row) => row.id);
    const now = new Date();

    // ---- The project and everything in it
    const ours = { workspace_id: to.id };
    await trx
      .updateTable("project")
      .set({ ...ours, updated_at: now })
      .where("id", "=", input.projectId)
      .execute();
    await trx
      .updateTable("environment")
      .set(ours)
      .where("project_id", "=", input.projectId)
      .execute();
    await trx.updateTable("service").set(ours).where("project_id", "=", input.projectId).execute();
    await trx
      .updateTable("deployment")
      .set(ours)
      .where("project_id", "=", input.projectId)
      .execute();
    await trx
      .updateTable("variable_set")
      .set(ours)
      .where((eb) =>
        eb.or([
          eb("environment_id", "in", environments),
          ...(ids.length > 0 ? [eb("service_id", "in", ids)] : []),
        ]),
      )
      .execute();
    if (ids.length > 0) {
      for (const table of [
        "deploy_webhook",
        "source_upload",
        "git_service_hook",
        "task",
      ] as const) {
        await trx.updateTable(table).set(ours).where("service_id", "in", ids).execute();
      }
      await trx.updateTable("pull_request_preview").set(ours).where("app_id", "in", ids).execute();
      // The old workspace's status page never shows another workspace's services.
      await trx.deleteFrom("status_page_service").where("service_id", "in", ids).execute();
      // Its backups stay where they are: files in the old workspace's destinations.
      await trx
        .updateTable("backup_run")
        .set({ service_id: null, schedule_id: null })
        .where("service_id", "in", ids)
        .execute();
    }

    const zones = new Set<string>();
    await bringServers(services, trx, input, zones);
    // What ran on a server that stays keeps no name of it: it isn't this workspace's.
    const brought = input.bring.map((server) => server.serverId);
    await trx
      .updateTable("deployment")
      .set({ server_name: FORMER_SERVER })
      .where("project_id", "=", input.projectId)
      .where("server_id", "is not", null)
      .$if(brought.length > 0, (query) => query.where("server_id", "not in", brought))
      .execute();

    // ---- Where the copied services run, and where the code comes from
    // Databases last: their public ports can change, the ports apps and stacks publish can't.
    const databasesLast = [...input.items].sort(
      (a, b) => Number(isDatabaseKind(a.kind)) - Number(isDatabaseKind(b.kind)),
    );
    for (const item of databasesLast) {
      if (item.copies && item.toServerId) {
        const port = await publicPortThere(trx, item, notes);
        await trx
          .updateTable("service")
          // Its deploy there gives it a port on that server's own address (spec 65.2).
          .set({ server_id: item.toServerId, ...port, local_port: null, updated_at: now })
          .where("id", "=", item.serviceId)
          .execute();
      }
      const source = input.code.get(item.serviceId);
      if (!source) continue;
      const path = source.kind === "provider" ? "{source,providerId}" : "{source,sshKeyId}";
      await trx
        .updateTable("service")
        .set({
          settings: sql<string>`jsonb_set(settings, ${path}::text[], ${JSON.stringify(source.id)}::jsonb)`,
        })
        .where("id", "=", item.serviceId)
        .execute();
      // The push webhook at the host stays valid: its address and secret don't change.
      if (source.kind === "provider") {
        await trx
          .updateTable("git_service_hook")
          .set({ provider_id: source.id })
          .where("service_id", "=", item.serviceId)
          .execute();
      }
    }

    await moveHostnames(trx, input, environments, addresses, notes, zones);
    await copyCertificates(services, trx, input);
    notes.push(...(await moveSchedules(trx, input)));

    await pruneScopes(trx, from.id, {
      projects: [input.projectId],
      environments,
      services: ids,
    });
    await recordMoved(services, trx, input);
    await noteIn(trx, input.moveId, notes);
    await trx
      .updateTable("project_move")
      .set({
        switched_at: now,
        phase: "deploying",
        waiting_since: null,
        waiting_for: null,
        zones: JSON.stringify([...zones]),
      })
      .where("id", "=", input.moveId)
      .execute();
  });
}

/** Both workspaces' audit logs say it, each naming the other workspace. */
async function recordMoved(services: ControlServices, trx: Db, input: SwitchInput): Promise<void> {
  const { from, to, personId } = input;
  const person = await trx
    .selectFrom("person")
    .select("email")
    .where("id", "=", personId)
    .executeTakeFirst();
  const actor = { kind: "person" as const, personId, label: person?.email ?? null };
  const target = { kind: "project", id: input.projectId };
  const details = { name: input.projectName, services: input.items.length };
  await recordAudit(trx, services.log, actor, {
    action: "project.moved-out",
    workspaceId: from.id,
    target,
    details: { ...details, to: to.name },
  });
  await recordAudit(trx, services.log, actor, {
    action: "project.moved-in",
    workspaceId: to.id,
    target,
    details: { ...details, from: from.name },
  });
}

const isString = (value: string | null): value is string => value !== null;

const CHANGED = "Something in this project or on its servers changed while it was being moved.";

interface LockedServer {
  id: string;
  workspace_id: string;
  name: string;
  address: string;
  port: number;
  ssh_key_id: string;
}

/** What the plan rests on, asked again under the locks. */
async function checkStill(
  trx: Db,
  input: SwitchInput,
  servers: readonly LockedServer[],
): Promise<void> {
  for (const workspace of [input.from, input.to]) {
    const role = await membershipRole(trx, workspace.id, input.personId);
    if (!role || !isWorkspaceAdmin(role)) {
      throw new AppError(
        "forbidden",
        `Whoever started the move is no longer an owner or admin of ${workspace.name}.`,
      );
    }
  }
  const now = await trx
    .selectFrom("service")
    .select(["id", "server_id", "deleting_run_id", "moving_id"])
    .where("project_id", "=", input.projectId)
    .where("workspace_id", "=", input.from.id)
    .where("preview_of", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
  const known = new Map(input.items.map((item) => [item.serviceId, item]));
  const same =
    now.length === input.items.length &&
    now.every(
      (row) =>
        known.get(row.id)?.fromServerId === row.server_id &&
        row.deleting_run_id === null &&
        row.moving_id === input.moveId,
    );
  if (!same) throw new AppError("conflict", CHANGED);
  const byId = new Map(servers.map((server) => [server.id, server]));
  for (const item of input.items) {
    if (item.fromServerId && byId.get(item.fromServerId)?.workspace_id !== input.from.id) {
      throw new AppError("conflict", CHANGED);
    }
    if (item.toServerId && byId.get(item.toServerId)?.workspace_id !== input.to.id) {
      throw new AppError("conflict", CHANGED);
    }
  }
  const bring = input.bring.map((server) => server.serverId);
  if (bring.length === 0) return;
  const there = await trx
    .selectFrom("server")
    .select(["name", "address", "port"])
    .where("workspace_id", "=", input.to.id)
    .execute();
  for (const id of bring) {
    const server = byId.get(id) as LockedServer;
    if (there.some((item) => item.name.toLowerCase() === server.name.toLowerCase())) {
      throw new AppError(
        "conflict",
        `${input.to.name} has a server named ${server.name} by now. Rename one of them, then start the move again.`,
      );
    }
    const same = there.find(
      (item) =>
        item.port === server.port && item.address.toLowerCase() === server.address.toLowerCase(),
    );
    if (same) {
      throw new AppError(
        "conflict",
        `${input.to.name} has a server at the address of ${server.name} by now.`,
      );
    }
  }
  const other = await trx
    .selectFrom("service")
    .select("name")
    .where("server_id", "in", bring)
    .where("project_id", "!=", input.projectId)
    .executeTakeFirst();
  if (other) {
    throw new AppError(
      "conflict",
      "A service of another project was put on a server that was coming along.",
    );
  }
  const keys = input.bring.map((server) => server.keyId);
  if (input.bring.some((server) => byId.get(server.serverId)?.ssh_key_id !== server.keyId)) {
    throw new AppError("conflict", CHANGED);
  }
  const sharing =
    (await trx
      .selectFrom("server")
      .select("name")
      .where("ssh_key_id", "in", keys)
      .where("id", "not in", bring)
      .executeTakeFirst()) ??
    (await trx
      .selectFrom("service")
      .select("name")
      .where("workspace_id", "=", input.from.id)
      .where("project_id", "!=", input.projectId)
      .where(sql<string>`settings -> 'source' ->> 'type'`, "=", "git")
      .where(sql<string>`settings -> 'source' ->> 'sshKeyId'`, "in", keys)
      .executeTakeFirst());
  if (sharing) {
    throw new AppError(
      "conflict",
      `The SSH key of a server that was coming along is now used by ${sharing.name} too.`,
    );
  }
}

/** The servers that come along, with their SSH keys, sealed for the new workspace. */
async function bringServers(
  services: ControlServices,
  trx: Db,
  { bring, from, to }: SwitchInput,
  zones: Set<string>,
): Promise<void> {
  const serverIds = bring.map((server) => server.serverId);
  if (serverIds.length === 0) return;
  const keyIds = [...new Set(bring.map((server) => server.keyId))];
  const keys = await trx
    .selectFrom("ssh_key")
    .select(["id", "name", "private_key_sealed"])
    .where("id", "in", keyIds)
    .where("workspace_id", "=", from.id)
    .forUpdate()
    .execute();
  for (const key of keys) {
    const opened = services.secrets.open(
      key.private_key_sealed,
      privateKeyContext(from.id, key.id),
    );
    if (!opened.ok) {
      throw new AppError(
        "conflict",
        `The SSH key ${key.name} can't be read any more, so its server can't come along. Add the key again first.`,
      );
    }
    await trx
      .updateTable("ssh_key")
      .set({
        workspace_id: to.id,
        private_key_sealed: services.secrets.seal(opened.value, privateKeyContext(to.id, key.id)),
        updated_at: new Date(),
      })
      .where("id", "=", key.id)
      .execute();
  }
  await trx.deleteFrom("agent_session_key").where("ssh_key_id", "in", keyIds).execute();
  await trx
    .updateTable("server")
    .set({ workspace_id: to.id })
    .where("id", "in", serverIds)
    .execute();
  for (const table of ["server_setup_run", "runner_update", "server_removal", "task"] as const) {
    await trx
      .updateTable(table)
      .set({ workspace_id: to.id })
      .where("server_id", "in", serverIds)
      .execute();
  }
  await trx
    .updateTable("server_restart")
    .set({ workspace_id: to.id })
    .where("target", "in", serverIds)
    .execute();
  // Hostnames kept for these servers that no service has; those of services go with them.
  const spare = await trx
    .selectFrom("hostname")
    .select(["id", "zone_id"])
    .where("target", "in", serverIds)
    .where("service_id", "is", null)
    .execute();
  for (const row of spare) {
    if (row.zone_id) await leaveInZone(trx, row.id, null);
    if (row.zone_id) zones.add(row.zone_id);
    await trx
      .updateTable("hostname")
      .set({ workspace_id: to.id, ...(row.zone_id ? OWN_NOW : {}), updated_at: new Date() })
      .where("id", "=", row.id)
      .execute();
  }
  await trx
    .updateTable("uploaded_certificate")
    .set({ workspace_id: to.id })
    .where("target", "in", serverIds)
    .execute();
  await trx
    .deleteFrom("access_scope_item")
    .where("workspace_id", "=", from.id)
    .where((eb) =>
      eb.or([
        eb.and([eb("object_kind", "=", "server"), eb("object_id", "in", serverIds)]),
        eb.and([eb("object_kind", "=", "ssh_key"), eb("object_id", "in", keyIds)]),
      ]),
    )
    .execute();
}

/** A database's public port on the new server: the same one, or a free one when it is taken. */
async function publicPortThere(
  trx: Db,
  item: SwitchItem,
  notes: string[],
): Promise<{ public_port?: number | null }> {
  const row = await trx
    .selectFrom("service")
    .select(["public_port"])
    .where("id", "=", item.serviceId)
    .executeTakeFirstOrThrow();
  if (row.public_port === null || !item.toServerId) return {};
  if (!(await portTaken(trx, item, row.public_port))) return {};
  const free = await allocatePublicPort(trx, item.toServerId);
  notes.push(
    free === null
      ? `${item.name} has no public port any more: port ${row.public_port} is taken on its new server, and none is free.`
      : `${item.name} is reachable on port ${free} now: port ${row.public_port} is taken on its new server.`,
  );
  return { public_port: free };
}

/** Whether anything else on the new server publishes this TCP port. */
export async function portTaken(
  db: Db,
  item: { serviceId: string; toServerId: string | null },
  port: number,
): Promise<boolean> {
  const taken = await portConflicts(db, { id: item.serviceId, server_id: item.toServerId }, [
    { containerPort: port, publishedPort: port, protocol: "tcp", mode: "host" },
  ]);
  return taken.length > 0;
}

/** A hostname whose zone stays with the old workspace: an address of the person's own from now on. */
const OWN_NOW = {
  source: "own" as const,
  zone_id: null,
  automatic: false,
  replace_on_deploy: false,
};

/** Its record stays in the zone as one of the person's own, at the new address if there is one. */
async function leaveInZone(trx: Db, hostnameId: string, address: string | null): Promise<void> {
  await trx
    .updateTable("dns_record")
    .set({
      managed: false,
      hostname_id: null,
      ...(address ? { value: address } : {}),
      updated_at: new Date(),
    })
    .where("hostname_id", "=", hostnameId)
    .where("type", "=", "A")
    .execute();
}

/** The project's addresses. `zones` gets the old workspace's zones whose records changed. */
async function moveHostnames(
  trx: Db,
  input: SwitchInput,
  environments: readonly string[],
  addresses: ReadonlyMap<string, string | null>,
  notes: string[],
  zones: Set<string>,
): Promise<void> {
  // A zone is the old workspace's; without one, the new workspace's own default applies.
  await trx
    .deleteFrom("environment_hostname_default")
    .where("environment_id", "in", environments)
    .where("source", "=", "zone")
    .execute();
  await trx
    .updateTable("environment_hostname_default")
    .set({ workspace_id: input.to.id })
    .where("environment_id", "in", environments)
    .execute();
  for (const item of input.items) {
    const rows = await trx
      .selectFrom("hostname")
      .select(["id", "zone_id", "host", "source"])
      .where("service_id", "=", item.serviceId)
      .orderBy("host")
      .execute();
    const address = item.toServerId ? (addresses.get(item.toServerId) ?? null) : null;
    for (const row of rows) {
      if (row.zone_id) {
        await leaveInZone(trx, row.id, item.copies ? address : null);
        zones.add(row.zone_id);
      } else if (row.source === "own" && item.copies) {
        notes.push(`Point ${row.host} at ${address ?? "the address of its new server"}.`);
      }
      await trx
        .updateTable("hostname")
        .set({
          workspace_id: input.to.id,
          ...(row.zone_id ? OWN_NOW : {}),
          ...(item.copies && item.toServerId
            ? { target: item.toServerId, dns: null, dns_checked_at: null }
            : {}),
          updated_at: new Date(),
        })
        .where("id", "=", row.id)
        .execute();
    }
  }
}

/** An uploaded certificate for a copied service's domain is on its new server too. */
async function copyCertificates(
  services: ControlServices,
  trx: Db,
  input: SwitchInput,
): Promise<void> {
  for (const item of input.items) {
    if (!item.copies || !item.toServerId) continue;
    const hosts = (
      await trx
        .selectFrom("hostname")
        .select("host")
        .where("service_id", "=", item.serviceId)
        .execute()
    ).map((row) => row.host);
    if (hosts.length === 0) continue;
    const uploads = await trx
      .selectFrom("uploaded_certificate")
      .selectAll()
      .where("target", "=", targetOf(item.fromServerId))
      .where("workspace_id", "=", input.from.id)
      .execute();
    for (const upload of uploads) {
      if (!hosts.some((host) => certificateCovers(upload.names, host))) continue;
      const there = await trx
        .selectFrom("uploaded_certificate")
        .select("id")
        .where("target", "=", item.toServerId)
        .where("fingerprint", "=", upload.fingerprint)
        .executeTakeFirst();
      if (there) continue;
      const opened = services.secrets.open(upload.key_sealed, keyContext(upload.id));
      if (!opened.ok) continue;
      const id = randomUUID();
      await trx
        .insertInto("uploaded_certificate")
        .values({
          id,
          workspace_id: input.to.id,
          name: upload.name,
          target: item.toServerId,
          certificate_pem: upload.certificate_pem,
          key_sealed: services.secrets.seal(opened.value, keyContext(id)),
          names: upload.names,
          not_before: upload.not_before,
          not_after: upload.not_after,
          issuer: upload.issuer,
          fingerprint: upload.fingerprint,
          created_by: input.personId,
        })
        .execute();
    }
  }
}

/** The backup schedules go on with the chosen destination, or are removed without one. */
async function moveSchedules(trx: Db, input: SwitchInput): Promise<string[]> {
  const notes: string[] = [];
  for (const item of input.items) {
    const rows = await trx
      .selectFrom("backup_schedule")
      .select(["id", "inner_service", "folder", "volume_name", "cron", "enabled"])
      .where("service_id", "=", item.serviceId)
      .orderBy("created_at")
      .execute();
    if (rows.length === 0) continue;
    if (!input.destinationId) {
      await trx.deleteFrom("backup_schedule").where("service_id", "=", item.serviceId).execute();
      continue;
    }
    // Held until the end, so it can't be deleted before the schedules point at it.
    const destination = await trx
      .selectFrom("backup_destination")
      .select("id")
      .where("id", "=", input.destinationId)
      .where("workspace_id", "=", input.to.id)
      .forShare()
      .executeTakeFirst();
    if (!destination) {
      throw new AppError(
        "conflict",
        `The backup destination chosen for the schedules isn't in ${input.to.name} any more. Start the move again and choose another.`,
      );
    }
    const zone = await serverTimeZone(trx, item.copies ? item.toServerId : item.fromServerId);
    const seen = new Set<string>();
    for (const row of rows) {
      // One from 0.1.x may have none: its files went straight under the app's name.
      const folder = row.folder || item.appName;
      const place = JSON.stringify([row.inner_service ?? "", folder, row.volume_name ?? ""]);
      if (seen.has(place)) {
        await trx.deleteFrom("backup_schedule").where("id", "=", row.id).execute();
        notes.push(
          `${item.name} had two backup schedules that differed only in their destination. One of them was removed.`,
        );
        continue;
      }
      seen.add(place);
      await trx
        .updateTable("backup_schedule")
        .set({
          workspace_id: input.to.id,
          destination_id: input.destinationId,
          folder,
          runs_for: input.personId,
          expected_from: new Date(),
          late_told: null,
          // 0.1.x's own files are in the old destination, not in this one.
          legacy_files: false,
          next_run_at: row.enabled ? nextRunFor(row.cron, zone) : null,
          updated_at: new Date(),
        })
        .where("id", "=", row.id)
        .execute();
    }
  }
  return notes;
}
