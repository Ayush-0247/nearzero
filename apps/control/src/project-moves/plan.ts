import { createHash } from "node:crypto";
import {
  AppError,
  formatBytes,
  HOST_SERVER_ID,
  isDatabaseKind,
  type MoveChoices,
  type MovePlan,
  type MovePlanServer,
  type MoveTargetView,
  type MoveWay,
} from "@nearzero/shared";
import { sql } from "kysely";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import type { WorkspaceAccess } from "../access/grants.ts";
import { accessOfPerson } from "../backups/volumes.ts";
import { composePublishedPorts } from "../compose-runtime/plan.ts";
import type { Db } from "../db/database.ts";
import type { MovePiece } from "../db/schema.ts";
import { type Candidate, projectCandidates } from "../deletion/plan.ts";
import { isRunTracked } from "../deletion/state.ts";
import { portConflicts } from "../deploys/pipeline.ts";
import { describeTarget } from "../domains/addresses.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import {
  missingSecurityStep,
  type SignInFacts,
  securityStepMessage,
} from "../identity/sign-in-rules.ts";
import type { Logger } from "../log.ts";
import { movedNotFinalized } from "../migration/moves.ts";
import { isOurId } from "../projects/objects.ts";
import { targetOf } from "../runners/hub.ts";
import { beingDeleted } from "../server-setup/removing.ts";
import { serverRestarting } from "../server-setup/server-restart-state.ts";
import { HOST_NAME } from "../servers/targets.ts";
import { readAppSettings } from "../service-runtime/app-settings.ts";
import { reasonOf, ServerOps } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import { listMemberships, workspaceMayUseHost } from "../workspaces/workspaces.ts";
import { type CodeAfterMove, codeAfterMove } from "./code.ts";
import { runningContainers } from "./containers.ts";
import { isAway } from "./copy.ts";
import {
  bytesOf,
  dataOf,
  type LeftBehind,
  type Measured,
  measureOn,
  piecesFrom,
  RunnerTooOld,
  roomNeeded,
  type ServiceData,
} from "./data.ts";
import { portTaken } from "./switch.ts";

/**
 * What moving a project to another workspace would do (spec 55.2 to 55.5): which servers come
 * along, what is copied and how much, what is different afterwards, and what stands in the way.
 * The start of a move and its background job make the same plan again, so nothing that changed
 * since the person read it goes by unseen.
 */

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "a", "a and b", "a, b and c", and past five only how many more. */
export function listed(names: readonly string[]): string {
  const shown = names.slice(0, 5);
  const more = names.length - shown.length;
  const all = more > 0 ? [...shown, `${more} more`] : shown;
  if (all.length < 2) return all[0] ?? "";
  return `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

export interface Destination {
  id: string;
  name: string;
  slug: string;
  access: WorkspaceAccess;
}

/** The workspaces the person can move a project to: the others they own or administer (55.1). */
export async function moveTargets(
  services: ControlServices,
  actor: WorkspaceActor,
  session: SignInFacts,
): Promise<MoveTargetView[]> {
  const out: MoveTargetView[] = [];
  for (const workspace of await listMemberships(services.db, actor.personId)) {
    if (workspace.id === actor.workspace.id || !isWorkspaceAdmin(workspace.role)) continue;
    const step = await missingSecurityStep(services.db, workspace, session);
    out.push({
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      refusal: step ? securityStepMessage(step) : null,
    });
  }
  return out;
}

const NO_SUCH_WORKSPACE = "This workspace doesn't exist, or you aren't an owner or admin of it.";

export async function moveDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  session: SignInFacts,
  workspaceId: string,
): Promise<Destination> {
  const target = (await moveTargets(services, actor, session)).find(
    (item) => item.id === workspaceId,
  );
  const access = target ? await accessOfPerson(services, workspaceId, actor.personId) : null;
  if (!target || !access) throw new AppError("not_found", NO_SUCH_WORKSPACE);
  if (target.refusal) throw new AppError("sign_in_step_required", target.refusal);
  return { id: target.id, name: target.name, slug: target.slug, access };
}

export interface MoveItem {
  row: Candidate;
  way: MoveWay | null;
  /** The server its data goes to; null when its server comes along, or none was chosen. */
  toServerId: string | null;
  /** Marked as running, or found running on its server although it isn't. */
  running: boolean;
  commit: string | null;
  pieces: MovePiece[];
}

export interface MoveModel {
  plan: MovePlan;
  items: MoveItem[];
  environments: { id: string; name: string }[];
  code: Map<string, CodeAfterMove>;
  /** The servers that go along, and the SSH keys that go with them. */
  bring: { serverId: string; keyId: string }[];
  destinationId: string | null;
  busy: Busy;
  /** The blockers that only say a server doesn't answer: a move that has begun waits for those. */
  passing: string[];
}

interface ServerRow {
  id: string;
  name: string;
  address: string;
  port: number;
  ssh_key_id: string;
  setup_state: string;
}

const serverColumns = ["id", "name", "address", "port", "ssh_key_id", "setup_state"] as const;

export function fingerprintOf(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 32);
}

/** Why each of the project's servers can't come along, by its id; one that can has none. */
async function bringRefusals(
  db: Db,
  from: { id: string },
  to: { id: string; name: string },
  projectId: string,
  servers: readonly ServerRow[],
  copied: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const refusals = new Map<string, string>();
  const ids = servers.map((server) => server.id);
  if (ids.length === 0) return refusals;
  const others = await db
    .selectFrom("service")
    .select("server_id")
    .distinct()
    .where("server_id", "in", ids)
    .where("project_id", "!=", projectId)
    .execute();
  const alsoOthers = new Set(others.map((row) => row.server_id));
  const there = await db
    .selectFrom("server")
    .select(["name", "address", "port"])
    .where("workspace_id", "=", to.id)
    .execute();
  for (const server of servers) {
    if (alsoOthers.has(server.id)) {
      refusals.set(server.id, "Other projects run on it too, so it stays.");
    } else if (there.some((item) => item.name.toLowerCase() === server.name.toLowerCase())) {
      refusals.set(
        server.id,
        `${to.name} already has a server named ${server.name}. Rename one of them first.`,
      );
    } else if (
      there.some(
        (item) =>
          item.port === server.port && item.address.toLowerCase() === server.address.toLowerCase(),
      )
    ) {
      refusals.set(server.id, `${to.name} already has a server at the same address.`);
    }
  }
  const keys = [...new Set(servers.map((server) => server.ssh_key_id))];
  const [keyRows, keyServers, keyApps] = await Promise.all([
    db.selectFrom("ssh_key").select(["id", "name"]).where("id", "in", keys).execute(),
    db
      .selectFrom("server")
      .select(["id", "name", "ssh_key_id"])
      .where("workspace_id", "=", from.id)
      .where("ssh_key_id", "in", keys)
      .orderBy("name")
      .execute(),
    db
      .selectFrom("service")
      .select(["name", sql<string>`settings -> 'source' ->> 'sshKeyId'`.as("key_id")])
      .where("workspace_id", "=", from.id)
      .where("project_id", "!=", projectId)
      .where(sql<string>`settings -> 'source' ->> 'type'`, "=", "git")
      .where(sql<string>`settings -> 'source' ->> 'sshKeyId'`, "in", keys)
      .orderBy("name")
      .execute(),
  ]);
  const nameOfKey = new Map(keyRows.map((row) => [row.id, row.name]));
  // A key two servers share goes along only when both do, so this goes round until nothing changes.
  for (let changed = true; changed; ) {
    changed = false;
    for (const server of servers) {
      if (refusals.has(server.id)) continue;
      const staying = [
        ...keyServers
          .filter(
            (other) =>
              other.ssh_key_id === server.ssh_key_id &&
              other.id !== server.id &&
              (!ids.includes(other.id) || refusals.has(other.id) || copied.has(other.id)),
          )
          .map((other) => other.name),
        ...keyApps.filter((app) => app.key_id === server.ssh_key_id).map((app) => app.name),
      ];
      if (staying.length === 0) continue;
      refusals.set(
        server.id,
        `Its SSH key, ${nameOfKey.get(server.ssh_key_id) ?? "unknown"}, is also used by ${listed(staying)}. Give this server a key of its own first.`,
      );
      changed = true;
    }
  }
  return refusals;
}

/** What a move has to find at rest: its services, their previews and the servers it works on. */
export interface Busy {
  services: readonly Pick<Candidate, "id" | "name" | "deleting_run_id">[];
  previews: readonly string[];
  /** By id, with their names. */
  servers: ReadonlyMap<string, string>;
  /** The services that are stopped and copied: only their tasks are in the way. */
  copied: ReadonlySet<string>;
}

/** What is going on right now that a move has to wait for. */
export async function busyBlockers(db: Db, log: Logger, busy: Busy): Promise<string[]> {
  const { previews, copied } = busy;
  const candidates = busy.services;
  const out: string[] = [];
  const ids = candidates.map((row) => row.id);
  if (ids.length > 0) {
    const open = await db
      .selectFrom("deployment")
      .select("service_name")
      .distinct()
      .where("service_id", "in", [...ids, ...previews])
      .where("status", "in", ["queued", "building"])
      .execute();
    if (open.length > 0) {
      out.push(
        `${listed(open.map((row) => row.service_name))} ${open.length === 1 ? "is" : "are"} deploying. Wait until that is done.`,
      );
    }
    const backups = await db
      .selectFrom("backup_run as r")
      .innerJoin("service as s", "s.id", "r.service_id")
      .select("s.name")
      .distinct()
      .where("s.id", "in", ids)
      .where("r.status", "in", ["queued", "running"])
      .execute();
    if (backups.length > 0) {
      out.push(
        `${listed(backups.map((row) => row.name))} ${backups.length === 1 ? "is" : "are"} being backed up or restored. Wait until that is done.`,
      );
    }
    const tasks =
      copied.size === 0
        ? []
        : await db
            .selectFrom("task_run as r")
            .innerJoin("task as t", "t.id", "r.task_id")
            .select("t.name")
            .distinct()
            .where("t.service_id", "in", [...copied])
            .where("r.status", "in", ["queued", "running"])
            .execute();
    if (tasks.length > 0) {
      out.push(
        `The ${tasks.length === 1 ? "task" : "tasks"} ${listed(tasks.map((row) => row.name))} ${tasks.length === 1 ? "is" : "are"} running. Wait until that is done.`,
      );
    }
  }
  for (const row of candidates) {
    if (row.deleting_run_id) {
      const run = await db
        .selectFrom("delete_run")
        .select(["state", "job_id"])
        .where("id", "=", row.deleting_run_id)
        .executeTakeFirst();
      if (run && (await isRunTracked(db, run))) out.push(`${row.name} is being deleted.`);
    }
    if (await movedNotFinalized(db, row.id)) {
      out.push(`${row.name} is still being brought over from version 0.1. Finish that first.`);
    }
  }
  for (const [id, name] of busy.servers) {
    const server = await db
      .selectFrom("server")
      .select("setup_state")
      .where("id", "=", id)
      .executeTakeFirst();
    const updating = await db
      .selectFrom("runner_update")
      .select("id")
      .where("server_id", "=", id)
      .where("state", "=", "running")
      .executeTakeFirst();
    if (server?.setup_state === "running") {
      out.push(`${name} is being set up. Wait until that is done.`);
    } else if (await beingDeleted(db, id)) {
      out.push(`${name} is being deleted.`);
    } else if (updating) {
      out.push(`${name}'s runner is being updated. Wait until that is done.`);
    } else if (await serverRestarting(db, id, log)) {
      out.push(`${name} is restarting. Wait until that is done.`);
    }
  }
  return out;
}

export interface PlanInput {
  from: { id: string; name: string };
  to: Destination;
  projectId: string;
  choices: MoveChoices;
  /** Asks the servers what there is to copy; without it, sizes and free space stay unknown. */
  measure: boolean;
  /** The move that is asking: its own hold and its own copies are no obstacle. */
  moveId?: string;
  signal?: AbortSignal;
}

export async function buildMove(services: ControlServices, input: PlanInput): Promise<MoveModel> {
  const { db } = services;
  const { from, to, choices } = input;
  const project = isOurId(input.projectId)
    ? await db
        .selectFrom("project")
        .select(["id", "name"])
        .where("id", "=", input.projectId)
        .where("workspace_id", "=", from.id)
        .executeTakeFirst()
    : undefined;
  if (!project) {
    throw new AppError("not_found", "This project doesn't exist in this workspace any more.");
  }
  const environments = await db
    .selectFrom("environment")
    .select(["id", "name"])
    .where("project_id", "=", project.id)
    .orderBy("created_at")
    .execute();
  const candidates = await projectCandidates(db, project.id);
  const previews = await db
    .selectFrom("service")
    .select("id")
    .where("project_id", "=", project.id)
    .where("preview_of", "is not", null)
    .execute();
  const blockers: string[] = [];
  const passing: string[] = [];
  const away = (text: string) => {
    blockers.push(text);
    passing.push(text);
  };
  const failed = (error: unknown, text: string) => {
    if (isAway(error)) away(text);
    else blockers.push(text);
  };

  // ---- The servers
  const usedIds = [...new Set(candidates.flatMap((row) => (row.server_id ? [row.server_id] : [])))];
  const used: ServerRow[] =
    usedIds.length === 0
      ? []
      : await db
          .selectFrom("server")
          .select(serverColumns)
          .where("id", "in", usedIds)
          .orderBy(sql`lower(name)`)
          .execute();
  const there: ServerRow[] = await db
    .selectFrom("server")
    .select(serverColumns)
    .where("workspace_id", "=", to.id)
    .where("setup_state", "=", "ready")
    .orderBy(sql`lower(name)`)
    .execute();
  const connected = there.filter((server) => services.runners.isOnline(server.id));
  const wantsCopy = new Set(
    Object.entries(choices.servers)
      .filter(([, choice]) => choice.way === "copy")
      .map(([id]) => id),
  );
  const refusals = await bringRefusals(db, from, to, project.id, used, wantsCopy);
  const onHost = candidates.filter((row) => row.server_id === null);
  if (onHost.length > 0 && !(await workspaceMayUseHost(db, to.id))) {
    refusals.set(HOST_SERVER_ID, `${to.name} isn't allowed to run apps on Nearzero's own server.`);
  }
  const servers: MovePlanServer[] = [];
  const serverList = [
    ...(onHost.length > 0 ? [{ id: HOST_SERVER_ID, name: HOST_NAME, isHost: true }] : []),
    ...used.map((server) => ({ id: server.id, name: server.name, isHost: false })),
  ];
  for (const server of serverList) {
    const bringRefusal = refusals.get(server.id) ?? null;
    const choice = choices.servers[server.id];
    let way: MoveWay | null =
      choice?.way ?? (bringRefusal === null ? "bring" : connected.length > 0 ? "copy" : null);
    let goesTo: { id: string; name: string } | null = null;
    if (way === "bring" && bringRefusal !== null) {
      blockers.push(`${server.name} can't come along. ${bringRefusal}`);
      way = null;
    } else if (way === "copy") {
      const target = choice?.serverId
        ? there.find((item) => item.id === choice.serverId)
        : connected[0];
      if (target && services.runners.isOnline(target.id)) {
        goesTo = { id: target.id, name: target.name };
      } else if (target) {
        away(`${target.name} isn't connected, so nothing can be copied to it.`);
        goesTo = { id: target.id, name: target.name };
      } else {
        blockers.push(
          connected.length > 0
            ? `Choose a server of ${to.name} for what runs on ${server.name}.`
            : `${to.name} has no server that is ready and connected. Add one there first.`,
        );
      }
    } else if (way === null) {
      blockers.push(
        `${server.name} can't come along, and ${to.name} has no server that is ready and connected. ${bringRefusal ?? ""}`.trim(),
      );
    }
    servers.push({
      ...server,
      services: candidates.filter((row) => (row.server_id ?? HOST_SERVER_ID) === server.id).length,
      way,
      bringRefusal,
      to: goesTo,
    });
  }
  const placeOf = new Map(servers.map((server) => [server.id, server]));
  const bring = used
    .filter((server) => placeOf.get(server.id)?.way === "bring")
    .map((server) => ({ serverId: server.id, keyId: server.ssh_key_id }));

  // ---- The services
  const commits = new Map(
    candidates.length === 0
      ? []
      : (
          await db
            .selectFrom("deployment")
            .select(["service_id", "commit_hash"])
            .where(
              "service_id",
              "in",
              candidates.map((row) => row.id),
            )
            .where("status", "in", ["active", "not_running"])
            .orderBy("created_at")
            .execute()
        ).map((row) => [row.service_id, row.commit_hash] as const),
  );
  const items: MoveItem[] = candidates.map((row) => {
    const place = placeOf.get(row.server_id ?? HOST_SERVER_ID);
    return {
      row,
      way: place?.way ?? null,
      toServerId: place?.to?.id ?? null,
      running: row.status === "running",
      commit: commits.get(row.id) ?? null,
      pieces: [],
    };
  });
  const copies = items.filter((item) => item.way === "copy");
  // A stopped stack may still have a container that was started by itself: what runs is stopped
  // for the copy, so it runs again afterwards.
  await Promise.all(
    copies.map(async (item) => {
      const { row } = item;
      const target = targetOf(row.server_id);
      if (item.running || !services.runners.isOnline(target)) return;
      const ops = new ServerOps(services, target, input.signal ?? new AbortController().signal);
      const service = { id: row.id, kind: row.kind, appName: row.app_name };
      try {
        item.running = (await runningContainers(ops, service)).length > 0;
      } catch (error) {
        // A server that doesn't answer is said below, and the move itself looks again.
        if (input.signal?.aborted) throw error;
      }
    }),
  );
  const busyServers = new Map(used.map((server) => [server.id, server.name]));
  for (const server of servers) if (server.to) busyServers.set(server.to.id, server.to.name);
  const busy: Busy = {
    services: candidates,
    previews: previews.map((row) => row.id),
    servers: busyServers,
    copied: new Set(copies.map((item) => item.row.id)),
  };
  // The move's own job looks at this itself, and waits for what began with it.
  if (!input.moveId) blockers.push(...(await busyBlockers(db, services.log, busy)));

  const code = await codeAfterMove(
    services,
    from.id,
    to,
    candidates,
    new Set(bring.map((server) => server.keyId)),
  );
  const changes: string[] = [];
  const quiet: string[] = [];
  for (const item of items) {
    const source = code.get(item.row.id);
    if (!source || source.id) continue;
    if (item.way === "copy" && item.running) {
      blockers.push(
        `${item.row.name} is built from ${source.repository}, and ${to.name} has no ${source.label} that can read it. Add one there first.`,
      );
    } else quiet.push(item.row.name);
  }
  if (quiet.length > 0) {
    changes.push(
      `${to.name} has no account or key that can read the code of ${listed(quiet)}. Choose one there before the next deploy.`,
    );
  }

  // ---- The data
  const notCopied: LeftBehind[] = [];
  const data = new Map<string, ServiceData>();
  for (const item of items) {
    // Its server comes along, or Nearzero's own stays where it is: only what it shares matters.
    if (item.way !== "copy") continue;
    const found = await dataOf(services, item.row, project.id);
    data.set(item.row.id, found);
    notCopied.push(...found.leftBehind);
    if (found.sharedOutside.length > 0) {
      blockers.push(
        `${item.row.name} shares the volume ${listed(found.sharedOutside)} with an app of another project.`,
      );
    }
  }
  for (const server of servers.filter((item) => item.way === "copy")) {
    const from = server.isHost ? null : server.id;
    const here = copies.filter((item) => item.row.server_id === from);
    const all = here.flatMap((item) => data.get(item.row.id) ?? []);
    if (!services.runners.isOnline(targetOf(from))) {
      away(`${server.name} isn't connected, so its data can't be copied.`);
      continue;
    }
    if (all.some((found) => !found.asked)) {
      away(`${server.name} didn't answer. Try again in a moment.`);
      continue;
    }
    if (!input.measure) continue;
    const volumes = all.flatMap((found) => found.volumes);
    const stacks = all.flatMap((found) => found.stack ?? []);
    let measured: Measured;
    try {
      measured = await measureOn(services, from, volumes, stacks, {
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      failed(
        error,
        error instanceof RunnerTooOld
          ? `${server.name}'s runner is too old to copy data. Use Update runner on the server's page first.`
          : `${server.name} couldn't say what there is to copy: ${reasonOf(error)}`,
      );
      continue;
    }
    const taken = new Set<string>();
    for (const item of here) {
      const found = data.get(item.row.id);
      if (!found) continue;
      const made = piecesFrom(found, item.row.name, measured, taken);
      item.pieces = made.pieces;
      notCopied.push(...made.leftBehind);
    }
  }

  // ---- The servers the data goes to
  if (input.measure) {
    for (const target of new Map(
      servers.flatMap((server) => (server.to ? [[server.to.id, server.to]] : [])) as [
        string,
        { id: string; name: string },
      ][],
    ).values()) {
      if (!services.runners.isOnline(target.id)) continue;
      const arriving = copies.filter((item) => item.toServerId === target.id);
      const pieces = arriving.flatMap((item) => item.pieces);
      const volumes = pieces.flatMap((piece) =>
        piece.place.type === "volume" ? [piece.place.name] : [],
      );
      const stacks = pieces.flatMap((piece) =>
        piece.place.type === "stack" ? [piece.place.project] : [],
      );
      let measured: Measured;
      try {
        measured = await measureOn(services, target.id, volumes, stacks, {
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (error) {
        if (input.signal?.aborted) throw error;
        failed(
          error,
          error instanceof RunnerTooOld
            ? `${target.name}'s runner is too old to receive data. Use Update runner on the server's page first.`
            : `${target.name} couldn't say whether there is room: ${reasonOf(error)}`,
        );
        continue;
      }
      // Two old servers may each have a volume of one name; on one server there is only one.
      const holder = new Map<string, MoveItem>();
      for (const item of arriving) {
        for (const { place } of item.pieces) {
          if (place.type !== "volume") continue;
          const other = holder.get(place.name);
          if (!other) holder.set(place.name, item);
          else {
            blockers.push(
              `${other.row.name} and ${item.row.name} each have a volume named ${place.name}, on different servers, so they can't go to the same one. Choose another server for one of them.`,
            );
          }
        }
      }
      const own = (moveId: string | null) => moveId !== null && moveId === input.moveId;
      const already = [
        ...volumes.filter((name) => {
          const found = measured.volumes.get(name);
          return found?.exists === true && !own(found.moveId);
        }),
        ...stacks.filter((name) => {
          const found = measured.stacks.get(name);
          return found?.exists === true && !own(found.moveId);
        }),
      ];
      if (already.length > 0) {
        blockers.push(
          `${target.name} already has an earlier copy of ${listed(already)}. Remove it there first.`,
        );
      }
      const needed = roomNeeded(pieces);
      if (measured.freeBytes !== null && needed > measured.freeBytes) {
        blockers.push(
          `${target.name} has ${formatBytes(measured.freeBytes)} free, and the copy needs ${formatBytes(needed)}.`,
        );
      }
    }
  }
  // Who has each port on the new servers, among what arrives: two old servers may each use one.
  const portHolders = new Map<string, MoveItem>();
  for (const item of copies) {
    if (!item.toServerId || isDatabaseKind(item.row.kind)) continue;
    const ports =
      item.row.kind === "application"
        ? readAppSettings(item.row.settings).ports
        : composePublishedPorts(item.row.settings, item.row.app_name).map((port) => ({
            id: "",
            containerPort: port.port,
            publishedPort: port.port,
            protocol: port.protocol,
            mode: "host" as const,
          }));
    for (const problem of await portConflicts(
      db,
      { id: item.row.id, server_id: item.toServerId },
      ports,
    )) {
      blockers.push(`${item.row.name}: ${problem}`);
    }
    for (const { publishedPort, protocol } of ports) {
      const key = `${item.toServerId} ${publishedPort}/${protocol}`;
      const other = portHolders.get(key);
      if (!other) portHolders.set(key, item);
      else if (other.row.server_id !== item.row.server_id) {
        blockers.push(
          `${other.row.name} and ${item.row.name} both publish port ${publishedPort}/${protocol.toUpperCase()}, so they can't go to the same server. Change the port of one of them, or choose another server for it.`,
        );
      }
    }
  }

  // ---- What is different afterwards
  const ids = candidates.map((row) => row.id);
  const none = ids.length === 0;
  const schedules = none
    ? 0
    : Number(
        (
          await db
            .selectFrom("backup_schedule")
            .select((eb) => eb.fn.countAll<number>().as("count"))
            .where("service_id", "in", ids)
            .executeTakeFirstOrThrow()
        ).count,
      );
  const destinations = await db
    .selectFrom("backup_destination")
    .select(["id", "name"])
    .where("workspace_id", "=", to.id)
    .orderBy(sql`lower(name)`)
    .execute();
  const chosen =
    choices.destinationId === undefined
      ? destinations[0]
      : destinations.find((item) => item.id === choices.destinationId);
  if (choices.destinationId && !chosen) {
    blockers.push(`That backup destination isn't in ${to.name} any more. Choose another.`);
  }
  if (schedules > 0) {
    changes.push(
      chosen
        ? `${plural(schedules, "backup schedule goes", "backup schedules go")} on with ${chosen.name}. Backups already made stay in ${from.name}.`
        : `${plural(schedules, "backup schedule is", "backup schedules are")} removed. Backups already made stay in ${from.name}.`,
    );
  }
  const hostnames = none
    ? []
    : await db
        .selectFrom("hostname as h")
        .leftJoin("dns_zone as z", "z.id", "h.zone_id")
        .select(["h.host", "h.source", "h.service_id", "z.name as zone"])
        .where("h.service_id", "in", ids)
        .orderBy("h.host")
        .execute();
  const copiedIds = new Set(copies.map((item) => item.row.id));
  const dns: MovePlan["dns"] = [];
  for (const row of hostnames) {
    if (row.source !== "own" || !row.service_id || !copiedIds.has(row.service_id)) continue;
    const target = items.find((item) => item.row.id === row.service_id)?.toServerId;
    const info = target ? await describeTarget(services, target) : null;
    dns.push({ host: row.host, address: info?.ipv4 ?? null });
  }
  const zoned = hostnames.filter((row) => row.zone);
  if (zoned.length > 0) {
    changes.push(
      `${listed(zoned.map((row) => row.host))} ${zoned.length === 1 ? "stays a record" : "stay records"} in ${from.name}'s DNS. Nearzero no longer keeps ${zoned.length === 1 ? "it" : "them"} up to date.`,
    );
  }
  const automatic = hostnames.filter(
    (row) =>
      (row.source === "platform" || row.source === "server") &&
      row.service_id !== null &&
      copiedIds.has(row.service_id),
  );
  if (automatic.length > 0) {
    changes.push(
      `${plural(automatic.length, "automatic address is", "automatic addresses are")} replaced by ${automatic.length === 1 ? "a new one" : "new ones"}.`,
    );
  }
  for (const item of copies) {
    if (item.row.public_port === null || !item.toServerId) continue;
    const key = `${item.toServerId} ${item.row.public_port}/tcp`;
    const taken =
      portHolders.has(key) ||
      (await portTaken(
        db,
        { serviceId: item.row.id, toServerId: item.toServerId },
        item.row.public_port,
      ));
    if (!taken) portHolders.set(key, item);
    else {
      changes.push(
        `Port ${item.row.public_port} is taken on ${placeOf.get(item.row.server_id ?? HOST_SERVER_ID)?.to?.name ?? "its new server"}, so ${item.row.name} gets another public port.`,
      );
    }
  }
  if (previews.length > 0) {
    changes.push(
      `${plural(previews.length, "pull request preview is", "pull request previews are")} closed. The next push brings ${previews.length === 1 ? "it" : "them"} back.`,
    );
  }
  const stopped = copies.filter((item) => !item.running && item.row.status !== "idle");
  if (stopped.length > 0) {
    changes.push(
      `${listed(stopped.map((item) => item.row.name))} ${stopped.length === 1 ? "isn't running, so it is" : "aren't running, so they are"} copied but not started.`,
    );
  }
  const shown = none
    ? undefined
    : await db
        .selectFrom("status_page_service")
        .select("service_id")
        .where("service_id", "in", ids)
        .limit(1)
        .executeTakeFirst();
  if (shown) changes.push(`${from.name}'s status page no longer shows it.`);
  changes.push(
    `People in ${from.name} can't open it any more. In ${to.name}, owners, admins and members with access to all projects can.`,
  );

  const copyBytes = input.measure ? bytesOf(copies.flatMap((item) => item.pieces)) : null;
  const downtime = copies.some((item) => item.running);
  const plan: MovePlan = {
    project,
    to: { id: to.id, name: to.name, slug: to.slug, refusal: null },
    servers,
    targets: connected.map((server) => ({ id: server.id, name: server.name })),
    destinations,
    destinationId: chosen?.id ?? null,
    schedules,
    items: items.map((item) => ({
      serviceId: item.row.id,
      name: item.row.name,
      kind: item.row.kind,
      environmentName: item.row.environment_name,
      way: item.way,
      bytes: input.measure && item.way === "copy" ? bytesOf(item.pieces) : null,
      down: item.way === "copy" && item.running,
    })),
    copyBytes,
    downtime,
    dns,
    changes,
    notCopied,
    blockers: [...new Set(blockers)],
    canMove: blockers.length === 0,
    fingerprint: fingerprintOf([
      project.id,
      project.name,
      to.id,
      environments.map((environment) => environment.id),
      servers.map((server) => [server.id, server.way, server.to?.id ?? null]),
      items.map((item) => [
        item.row.id,
        item.row.server_id,
        item.row.status,
        item.way,
        item.way === "copy" && item.running,
      ]),
      [...code.values()].map((source) => [source.serviceId, source.id]),
      hostnames.map((row) => row.host),
      chosen?.id ?? null,
      schedules,
    ]),
  };
  return {
    plan,
    items,
    environments,
    code,
    bring,
    destinationId: chosen?.id ?? null,
    busy,
    passing,
  };
}
