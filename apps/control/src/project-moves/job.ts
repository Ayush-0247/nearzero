import { AppError, isDatabaseKind, type ServiceKind } from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { wakeScheduler } from "../backups/scheduler-wake.ts";
import { accessOfPerson, savedVolumes } from "../backups/volumes.ts";
import { stackRank } from "../compose-runtime/runtime.ts";
import type { HeldPush, MovePiece } from "../db/schema.ts";
import { deployBus } from "../deploys/log.ts";
import { PushDeploysPaused, requestDeploy } from "../deploys/queue.ts";
import { routePrefix } from "../deploys/route-keys.ts";
import { describeTarget } from "../domains/addresses.ts";
import { pushUploads } from "../domains/certificates.ts";
import {
  assignAutomatic,
  automaticBase,
  dropRoute,
  HOSTNAME_COLUMNS,
  type HostnameRow,
  loadServices,
  matchesBase,
} from "../domains/hostnames.ts";
import { publishZones } from "../domains/zones.ts";
import { DeferJob, defineJob } from "../jobs/definition.ts";
import type { Logger } from "../log.ts";
import { teardownPreviewsOf } from "../previews/lifecycle.ts";
import { HubStopping, RunnerCommandError, targetOf } from "../runners/hub.ts";
import { HOST_NAME } from "../servers/targets.ts";
import { reasonOf, ServerOps } from "../service-runtime/server-ops.ts";
import { runnerTeardown, takeOffServer } from "../service-runtime/teardown.ts";
import type { ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { codeAfterMove } from "./code.ts";
import { runningContainers } from "./containers.ts";
import { copyPiece, isAway } from "./copy.ts";
import { bytesOf } from "./data.ts";
import { buildMove, busyBlockers, type Destination, listed, type MoveModel } from "./plan.ts";
import { letGo } from "./pushes.ts";
import {
  addNotes,
  cancelAsked,
  endMove,
  loadItems,
  loadMove,
  MOVE_JOB,
  type MoveItemRow,
  type MoveRow,
  moveTimes,
  pushesDeployed,
  release,
  setItem,
  setPhase,
} from "./store.ts";
import { MoveCancelled, switchWorkspace } from "./switch.ts";

/**
 * The background half of a move (spec 55.4, 55.5). Until the switch, everything it did can be
 * put back, and is, when something fails or the person cancels. After it nothing is undone:
 * each service is deployed in the new workspace, and what didn't work is said with the rest.
 *
 * It keeps its place in the database after every step, so a restart of Nearzero goes on where it
 * was. A server that isn't connected is waited for, half an hour at most.
 */

const payload = z.object({ moveId: z.string().regex(/^[0-9a-f-]{36}$/) });

/** Why a move can't go on, in words for the person; everything is put back. */
class MoveStopped extends Error {}

interface Ctx {
  services: ControlServices;
  log: Logger;
  signal: AbortSignal;
  move: MoveRow;
}

export function projectMoveJob(services: ControlServices) {
  return defineJob({
    kind: MOVE_JOB,
    payload,
    maxAttempts: 50,
    lane: "move",
    retryDelayMs: () => 10_000,
    run: ({ moveId }, { signal, log }) => carryOutMove(services, moveId, signal, log),
  });
}

/** Nearzero itself is stopping: the job runs again once it is back. */
function stopping(ctx: Ctx, error: unknown): boolean {
  return ctx.signal.aborted || error instanceof HubStopping || ctx.services.runners.stopping;
}

export async function carryOutMove(
  services: ControlServices,
  moveId: string,
  signal: AbortSignal,
  log: Logger,
): Promise<void> {
  const move = await loadMove(services.db, moveId);
  if (move?.state !== "running") return;
  const ctx: Ctx = { services, log, signal, move };
  if (move.switched_at) return finish(ctx);
  if (move.error !== null || move.cancel_requested_at) return undo(ctx, null);
  try {
    await check(ctx);
    await stopServices(ctx);
    await copyData(ctx);
    await changeWorkspace(ctx);
  } catch (error) {
    if (stopping(ctx, error) || error instanceof DeferJob) throw error;
    if (error instanceof MoveCancelled) return undo(ctx, null);
    if (isAway(error)) {
      const reason = reasonOf(error);
      if (await stillWaiting(ctx, reason)) throw new DeferJob(moveTimes.lookAgainMs, reason);
      return undo(ctx, `A server wasn't reachable for half an hour: ${reason}`);
    }
    return undo(ctx, wordsFor(ctx, error));
  }
  await finish(ctx);
}

const OWN_FAULT = "Nearzero itself ran into a problem. Its log says more.";

/** A reason the person can do something with; what is only Nearzero's own goes to its log. */
function wordsFor(ctx: Ctx, error: unknown): string {
  if (error instanceof AppError || error instanceof MoveStopped) return error.message;
  ctx.log.error("a move to another workspace failed", {
    moveId: ctx.move.id,
    error: reasonOf(error),
  });
  return OWN_FAULT;
}

/** Notes what is waited for; false once it has been half an hour. */
async function stillWaiting(ctx: Ctx, reason: string): Promise<boolean> {
  if (ctx.move.waiting_for !== reason) {
    ctx.log.warn("a move to another workspace waits", { moveId: ctx.move.id, reason });
  }
  const row = await ctx.services.db
    .updateTable("project_move")
    .set({
      waiting_since: sql<Date>`coalesce(waiting_since, now())`,
      waiting_for: reason,
    })
    .where("id", "=", ctx.move.id)
    .returning("waiting_since")
    .executeTakeFirstOrThrow();
  return Date.now() - (row.waiting_since?.getTime() ?? 0) < moveTimes.waitMs;
}

/** The servers a copy needs: those it takes from and those it copies to. */
const serversOf = (items: readonly MoveItemRow[]) =>
  new Set(
    items.flatMap((item) => (item.way === "copy" ? [item.from_server_id, item.to_server_id] : [])),
  );

/**
 * Nothing is waited for any more, once every server a copy needs is there. Data that couldn't be
 * copied although they were is waited for until it is: that a server answers other things says
 * nothing about it, and the half hour would begin again with every try.
 */
async function answered(ctx: Ctx, items: readonly MoveItemRow[]): Promise<void> {
  const { db, runners } = ctx.services;
  if (items.some((item) => item.pieces.some((piece) => piece.failing))) return;
  if ([...serversOf(items)].some((id) => !runners.isOnline(targetOf(id)))) return;
  await db
    .updateTable("project_move")
    .set({ waiting_since: null, waiting_for: null })
    .where("id", "=", ctx.move.id)
    .where("waiting_since", "is not", null)
    .execute();
}

/** Refuses, by its name, while a server isn't connected; the move then waits for it. */
async function needServer({ services }: Ctx, id: string | null): Promise<void> {
  if (services.runners.isOnline(targetOf(id))) return;
  throw new AppError("unavailable", `${await serverName(services, id)} isn't connected.`);
}

async function goOn(ctx: Ctx): Promise<void> {
  if (ctx.signal.aborted) throw new Error("Nearzero is stopping; the move goes on after it.");
  if (await cancelAsked(ctx.services.db, ctx.move.id)) throw new MoveCancelled();
}

// ---- Before the switch

async function destination(
  ctx: Ctx,
): Promise<{ from: { id: string; name: string }; to: Destination }> {
  const { services, move } = ctx;
  if (!move.from_workspace_id || !move.to_workspace_id) {
    throw new MoveStopped("One of the two workspaces was deleted.");
  }
  const access = await accessOfPerson(services, move.to_workspace_id, move.requested_by);
  if (!access) {
    throw new MoveStopped(
      `Whoever started the move is no longer an owner or admin of ${move.to_workspace_name}.`,
    );
  }
  const workspace = await services.db
    .selectFrom("workspace")
    .select(["id", "name", "slug"])
    .where("id", "=", move.to_workspace_id)
    .executeTakeFirstOrThrow();
  return {
    from: { id: move.from_workspace_id, name: move.from_workspace_name },
    to: { ...workspace, access },
  };
}

/** Looks at everything once more, now that nothing in the project can change. */
async function check(ctx: Ctx): Promise<void> {
  const { services, move } = ctx;
  const { db } = services;
  if (move.phase !== "waiting" && move.phase !== "checking") return;
  await goOn(ctx);
  if (move.phase === "waiting") await setPhase(db, move.id, "checking");
  const items = await loadItems(db, move.id);
  for (const id of serversOf(items)) await needServer(ctx, id);
  const model = await buildMove(services, {
    ...(await destination(ctx)),
    projectId: move.project_id,
    choices: move.choices,
    measure: true,
    moveId: move.id,
    signal: ctx.signal,
  });
  // A backup or a task may have begun in the moment the move did.
  const busy = await busyBlockers(db, services.log, model.busy);
  if (busy.length > 0) {
    if (await stillWaiting(ctx, busy[0] as string)) {
      throw new DeferJob(moveTimes.lookAgainMs, busy[0] as string);
    }
    throw new MoveStopped(busy[0] as string);
  }
  const lasting = model.plan.blockers.filter((text) => !model.passing.includes(text));
  if (lasting.length > 0) throw new MoveStopped(lasting.join(" "));
  // Only a server that doesn't answer right now is in the way: that is waited for.
  if (model.passing.length > 0) throw new AppError("unavailable", model.passing[0] as string);
  const found = new Map(model.items.map((item) => [item.row.id, item]));
  if (model.items.length !== items.length || items.some((item) => !found.has(item.service_id))) {
    throw new MoveStopped("The project's services changed while the move began. Start it again.");
  }
  for (const item of items) {
    const now = found.get(item.service_id) as MoveModel["items"][number];
    await setItem(db, item, {
      pieces: now.pieces,
      was_running: item.was_running || now.running,
      total_bytes: item.way === "copy" ? bytesOf(now.pieces) : null,
    });
  }
  await setPhase(db, move.id, "stopping");
}

/** Apps first, then stacks, then databases, so nothing writes to a database that is gone. */
function stopRank(kind: ServiceKind): number {
  return isDatabaseKind(kind) ? 2 : kind === "compose" ? 1 : 0;
}

const byStop = (a: MoveItemRow, b: MoveItemRow) =>
  stopRank(a.kind) - stopRank(b.kind) || a.position - b.position;

/**
 * Stops whatever runs of the services that are copied, whatever Nearzero last noted about them:
 * data that is written while it is read makes a copy nobody can use. It is asked again after
 * every wait and right before the switch, since Docker starts some containers by itself when
 * their server comes back. Answers the services whose copied data has to be copied again.
 */
async function stopServices(ctx: Ctx): Promise<string[]> {
  const { db } = ctx.services;
  const items = (await loadItems(db, ctx.move.id)).filter((item) => item.way === "copy");
  const again: string[] = [];
  for (const item of [...items].sort(byStop)) {
    await goOn(ctx);
    if (await stopService(ctx, item, items)) again.push(item.service_name);
  }
  await answered(ctx, items);
  if ((await loadMove(db, ctx.move.id))?.phase === "stopping") {
    await setPhase(db, ctx.move.id, "copying");
  }
  return again;
}

async function stopService(
  ctx: Ctx,
  item: MoveItemRow,
  items: readonly MoveItemRow[],
): Promise<boolean> {
  const { services, signal } = ctx;
  const { db } = services;
  await needServer(ctx, item.from_server_id);
  const ops = new ServerOps(services, targetOf(item.from_server_id), signal);
  const list = await runningContainers(ops, {
    id: item.service_id,
    kind: item.kind,
    appName: item.app_name,
  });
  if (list.length === 0) return false;
  const row = await db
    .selectFrom("service")
    .select(["kind", "app_name", "settings"])
    .where("id", "=", item.service_id)
    .executeTakeFirstOrThrow();
  if (item.kind === "compose") {
    const rank = stackRank(row.settings);
    list.sort((a, b) => rank(b) - rank(a));
  }
  // Both are written down before anything stops, so a restart of Nearzero forgets neither.
  const again = await copyAgain(db, items, item, row);
  item.stopped = [...new Set([...item.stopped, ...list.map((container) => container.id)])];
  item.was_running = true;
  if (item.state === "waiting") item.state = "stopping";
  const { stopped, was_running, state } = item;
  await setItem(db, item, { stopped, was_running, state });
  const seconds = isDatabaseKind(item.kind) ? 30 : 10;
  for (const container of list) {
    try {
      await ops.command(
        "container.stop",
        { id: container.id, timeoutSeconds: seconds },
        (seconds + 30) * 1000,
      );
    } catch (error) {
      if (error instanceof RunnerCommandError && error.runnerCode === "not_found") continue;
      if (stopping(ctx, error) || isAway(error)) throw error;
      throw new MoveStopped(`${item.service_name} couldn't be stopped: ${reasonOf(error)}`);
    }
  }
  const active = await db
    .selectFrom("deployment")
    .select("id")
    .where("service_id", "=", item.service_id)
    .where("status", "in", ["active", "not_running"])
    .executeTakeFirst();
  if (active) await setRunning(services, item.service_id, active.id, false);
  return again;
}

/**
 * What a service that ran may have written to since it was copied: its own data, and a volume it
 * shares with another app of the project, which was copied with that one.
 */
async function copyAgain(
  db: ControlServices["db"],
  items: readonly MoveItemRow[],
  ran: MoveItemRow,
  row: Pick<ServiceRow, "kind" | "app_name" | "settings">,
): Promise<boolean> {
  const volumes = new Set(savedVolumes(row));
  let again = false;
  for (const item of items) {
    if (item.from_server_id !== ran.from_server_id) continue;
    const stale = item.pieces.filter(
      ({ copied, place }) =>
        copied && (item === ran || (place.type === "volume" && volumes.has(place.name))),
    );
    if (stale.length === 0) continue;
    for (const piece of stale) piece.copied = false;
    item.state = "copying";
    await setItem(db, item, {
      pieces: item.pieces,
      state: item.state,
      copied_bytes: bytesCopied(item.pieces),
    });
    again = true;
  }
  return again;
}

const bytesCopied = (pieces: readonly MovePiece[]) =>
  pieces.reduce((sum, piece) => sum + (piece.copied ? (piece.bytes ?? 0) : 0), 0);

async function setRunning(
  services: ControlServices,
  serviceId: string,
  deploymentId: string,
  running: boolean,
): Promise<void> {
  const status = running ? "active" : "not_running";
  await services.db.transaction().execute(async (trx) => {
    await trx
      .updateTable("service")
      .set({ status: running ? "running" : "stopped", updated_at: new Date() })
      .where("id", "=", serviceId)
      .where("status", "!=", "deploying")
      .execute();
    await trx
      .updateTable("deployment")
      .set({ status, updated_at: sql<Date>`now()` })
      .where("id", "=", deploymentId)
      .where("status", "in", ["active", "not_running"])
      .execute();
  });
  deployBus.emit(deploymentId, { type: "status", status, error: null, finished: true });
}

async function copyData(ctx: Ctx): Promise<void> {
  const { db } = ctx.services;
  for (;;) {
    // Read again for every piece: a service that ran meanwhile has some to copy once more.
    const items = await loadItems(db, ctx.move.id);
    const item = items.find((one) => one.way === "copy" && one.state !== "copied");
    if (!item) return;
    const piece = item.pieces.find((one) => !one.copied);
    if (!piece) {
      await setItem(db, item, { state: "copied" });
      continue;
    }
    await goOn(ctx);
    if (item.state !== "copying") await setItem(db, item, { state: "copying" });
    const waited = await copyWatched(ctx, item, piece, bytesCopied(item.pieces));
    piece.copied = true;
    piece.failing = false;
    await setItem(db, item, { pieces: item.pieces, copied_bytes: bytesCopied(item.pieces) });
    await answered(ctx, items);
    if (waited) await stopServices(ctx);
  }
}

/**
 * One piece, with its progress saved and the person's cancel looked for about every second. The
 * two runners take up a copy again after a short break by themselves; one that stays away would
 * leave the other waiting, so this watches both and gives up on them after half an hour. Answers
 * whether one of them was away.
 */
async function copyWatched(
  ctx: Ctx,
  item: MoveItemRow,
  piece: MoveItemRow["pieces"][number],
  before: number,
): Promise<boolean> {
  const { services, move } = ctx;
  const cancel = new AbortController();
  let read = 0;
  let saved = -1;
  let looking = false;
  let awaySince: number | null = null;
  let waited = false;
  let lost: string | null = null;
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    void (async () => {
      if (await cancelAsked(services.db, move.id)) cancel.abort();
      const away = [item.from_server_id, item.to_server_id].find(
        (id) => !services.runners.isOnline(targetOf(id)),
      );
      if (away !== undefined) {
        const reason = `${await serverName(services, away)} isn't connected.`;
        if (awaySince === null) await stillWaiting(ctx, reason);
        awaySince ??= Date.now();
        waited = true;
        if (Date.now() - awaySince >= moveTimes.waitMs) {
          lost = reason;
          cancel.abort();
        }
      } else if (awaySince !== null) {
        awaySince = null;
        await answered(ctx, [item]);
      }
      if (read !== saved) {
        saved = read;
        await setItem(services.db, item, {
          copied_bytes: before + (piece.bytes === null ? read : Math.min(read, piece.bytes)),
        });
      }
    })()
      .catch(() => {})
      .finally(() => {
        looking = false;
      });
  }, moveTimes.pollMs);
  try {
    await copyPiece(services, {
      moveId: move.id,
      serviceId: item.service_id,
      from: item.from_server_id,
      to: item.to_server_id as string,
      piece,
      nameOf: (serverId) => serverName(services, serverId),
      onProgress: (progress) => {
        read = progress.readBytes;
      },
      signal: AbortSignal.any([ctx.signal, cancel.signal]),
    });
    return waited;
  } catch (error) {
    if (stopping(ctx, error)) throw error;
    if (lost !== null) throw new AppError("unavailable", lost);
    if (cancel.signal.aborted) throw new MoveCancelled();
    if (isAway(error)) {
      if ([...serversOf([item])].every((id) => services.runners.isOnline(targetOf(id)))) {
        piece.failing = true;
        await setItem(services.db, item, { pieces: item.pieces });
      }
      throw error;
    }
    throw new MoveStopped(
      `The data of ${item.service_name} couldn't be copied: ${reasonOf(error)}`,
    );
  } finally {
    clearInterval(timer);
  }
}

/** Right whether the move goes through or is stopped a moment later. */
const PREVIEW_CLOSED =
  "Closed because the app was being moved to another workspace. The next push brings this preview back.";

/** How often what runs again is copied again before the move gives up. */
const ROUNDS = 3;

async function changeWorkspace(ctx: Ctx): Promise<void> {
  const { services, move } = ctx;
  const { db } = services;
  await goOn(ctx);
  await setPhase(db, move.id, "switching");
  const { from, to } = await destination(ctx);
  const items = await loadItems(db, move.id);
  const rows = await db
    .selectFrom("service")
    .select(["id", "kind", "name", "settings", "server_id"])
    .where("project_id", "=", move.project_id)
    .where("preview_of", "is", null)
    .execute();
  const bringIds = [
    ...new Set(
      items.flatMap((i) => (i.way === "bring" && i.from_server_id ? [i.from_server_id] : [])),
    ),
  ];
  const bring = (
    bringIds.length === 0
      ? []
      : await db
          .selectFrom("server")
          .select(["id", "ssh_key_id"])
          .where("id", "in", bringIds)
          .execute()
  ).map((server) => ({ serverId: server.id, keyId: server.ssh_key_id }));
  const needed = new Set(
    items.flatMap((item) => (item.way === "copy" && item.was_running ? [item.service_id] : [])),
  );
  let code: Awaited<ReturnType<typeof codeAfterMove>>;
  for (let attempt = 1; ; attempt++) {
    code = await codeAfterMove(
      services,
      from.id,
      to,
      rows,
      new Set(bring.map((server) => server.keyId)),
    );
    const missing = [...code.values()].find((source) => !source.id && needed.has(source.serviceId));
    if (!missing) break;
    // It was there when the move began, so the Git host may only be slow to answer.
    if (attempt >= 3) {
      const name = items.find((item) => item.service_id === missing.serviceId)?.service_name;
      throw new MoveStopped(
        `${to.name} no longer has a ${missing.label} that can read ${missing.repository}, which ${name} is built from.`,
      );
    }
    await Bun.sleep(attempt * 5 * moveTimes.pollMs);
  }
  // Closed only now, when nothing else can stand in the way: the next push brings them back.
  for (const item of items) {
    if (item.kind !== "application") continue;
    const failed = await teardownPreviewsOf(
      services,
      runnerTeardown(services),
      item.service_id,
      ctx.signal,
    );
    if (failed)
      throw new MoveStopped(`A preview of ${item.service_name} couldn't be closed: ${failed}`);
    await db
      .updateTable("pull_request_preview")
      .set({ state: "removed", note: PREVIEW_CLOSED, updated_at: new Date() })
      .where("app_id", "=", item.service_id)
      .where("closed_at", "is", null)
      .where("state", "!=", "removed")
      .execute();
  }
  // The last look: from here on, what is on the old server doesn't count any more.
  for (let round = 1; ; round++) {
    const again = await stopServices(ctx);
    if (again.length === 0) break;
    if (round > ROUNDS) {
      throw new MoveStopped(
        `${listed(again)} started again on the old server each time the move had stopped ${again.length === 1 ? "it" : "them"}. Find out what starts ${again.length === 1 ? "it" : "them"} there, then move the project again.`,
      );
    }
    await setPhase(db, move.id, "copying");
    await copyData(ctx);
    await setPhase(db, move.id, "switching");
  }
  await switchWorkspace(services, {
    moveId: move.id,
    projectId: move.project_id,
    projectName: move.project_name,
    from,
    to,
    personId: move.requested_by as string,
    items: items.map((item) => ({
      serviceId: item.service_id,
      kind: item.kind,
      name: item.service_name,
      appName: item.app_name,
      copies: item.way === "copy",
      fromServerId: item.from_server_id,
      toServerId: item.to_server_id,
    })),
    code,
    bring,
    destinationId: move.choices.destinationId ?? null,
  });
}

// ---- Putting everything back

/**
 * Turns a move round, unless its project has changed workspace already: the answer to the switch
 * can get lost after it was saved. The switch holds this row until it is over and refuses once
 * there is an error on it, so it is always the one or the other.
 */
async function turnRound(ctx: Ctx, reason: string | null): Promise<MoveRow | null> {
  const undoing = sql`phase = 'undoing'`;
  const row = await ctx.services.db
    .updateTable("project_move")
    .set({
      error: sql<string | null>`coalesce(error, ${reason}::text)`,
      waiting_since: sql<Date | null>`case when ${undoing} then waiting_since end`,
      waiting_for: sql<string | null>`case when ${undoing} then waiting_for end`,
      // Until something is stopped there is nothing on the servers to put back.
      phase: sql<"undoing">`case when phase in ('waiting', 'checking') then phase else 'undoing' end`,
    })
    .where("id", "=", ctx.move.id)
    .where("state", "=", "running")
    .where("switched_at", "is", null)
    .returningAll()
    .executeTakeFirst();
  return row ?? null;
}

async function undo(ctx: Ctx, reason: string | null): Promise<void> {
  const { services, signal, log } = ctx;
  const { db } = services;
  const move = await turnRound(ctx, reason);
  if (!move) {
    if ((await loadMove(db, ctx.move.id))?.switched_at) await finish(ctx);
    return;
  }
  ctx.move = move;
  const items = await loadItems(db, move.id);
  const copies = items.filter((item) => item.way === "copy");
  // Each on its own, so one that can't be put back keeps nothing else down.
  const down: { name: string; error: unknown }[] = [];
  const left: { name: string; error: unknown }[] = [];
  const away = new Map<string | null, unknown>();
  const attempt = async (server: string | null, work: () => Promise<unknown>) => {
    if (away.has(server)) return away.get(server);
    try {
      await work();
      return null;
    } catch (error) {
      if (stopping(ctx, error)) throw error;
      if (isAway(error)) away.set(server, error);
      return error;
    }
  };
  for (const item of [...copies].sort(byStop).reverse()) {
    if (item.stopped.length === 0) continue;
    const error = await attempt(item.from_server_id, async () => {
      await startAgain(ctx, item);
      await setItem(db, item, { stopped: [], state: "waiting" });
    });
    if (error) down.push({ name: item.service_name, error });
  }
  if (move.phase === "undoing") {
    for (const to of new Set(copies.flatMap((item) => item.to_server_id ?? []))) {
      const stacks = copies.filter((item) => item.to_server_id === to && item.kind === "compose");
      const error = await attempt(to, () =>
        services.runners.command(
          to,
          "data.forget",
          { moveId: move.id, stacks: stacks.map((item) => item.app_name) },
          { timeoutMs: 5 * 60_000, signal },
        ),
      );
      if (error) left.push({ name: await serverName(services, to), error });
    }
  }
  if (away.size > 0) {
    const why = reasonOf([...away.values()][0]);
    if (await stillWaiting(ctx, why)) throw new DeferJob(moveTimes.lookAgainMs, why);
  }
  // Given up on: say what is left for the person, and let go of the project.
  const reasons = new Map<string, string[]>();
  for (const { name, error } of down) {
    const why = wordsFor(ctx, error);
    reasons.set(why, [...(reasons.get(why) ?? []), name]);
  }
  await addNotes(db, move.id, [
    ...[...reasons].map(([why, names]) => `${listed(names)} couldn't be started again: ${why}`),
    ...left.map(
      ({ name, error }) => `Part of the copy may still be on ${name}: ${wordsFor(ctx, error)}`,
    ),
  ]);
  await letGo(
    db,
    log,
    move.id,
    move.from_workspace_id,
    items.map((item) => item.service_id),
  );
  await endMove(db, move.id, move.error === null ? "cancelled" : "failed");
}

/** Starts exactly what the move stopped, last stopped first. */
async function startAgain(ctx: Ctx, item: MoveItemRow): Promise<void> {
  const { services, signal } = ctx;
  const ops = new ServerOps(services, targetOf(item.from_server_id), signal);
  let started = 0;
  let failure: unknown = null;
  for (const id of [...item.stopped].reverse()) {
    try {
      await ops.command("container.start", { id }, 60_000);
      started++;
    } catch (error) {
      if (stopping(ctx, error) || isAway(error)) throw error;
      const gone = error instanceof RunnerCommandError && error.runnerCode === "not_found";
      if (!gone) failure ??= error;
    }
  }
  const active =
    started === 0
      ? undefined
      : await services.db
          .selectFrom("deployment")
          .select("id")
          .where("service_id", "=", item.service_id)
          .where("status", "in", ["active", "not_running"])
          .executeTakeFirst();
  if (active) await setRunning(services, item.service_id, active.id, true);
  if (failure) throw failure;
  if (started === 0) {
    await addNotes(services.db, ctx.move.id, [
      `The container of ${item.service_name} is gone. Deploy it again.`,
    ]);
  }
}

// ---- After the switch

async function serverName(services: ControlServices, id: string | null): Promise<string> {
  if (id === null) return HOST_NAME;
  const row = await services.db
    .selectFrom("server")
    .select("name")
    .where("id", "=", id)
    .executeTakeFirst();
  return row?.name ?? "the old server";
}

/** Everything after the switch. It can stop anywhere: the next run goes on with what is left. */
async function finish(ctx: Ctx): Promise<void> {
  const { services, log } = ctx;
  const { db } = services;
  const move = (await loadMove(db, ctx.move.id)) as MoveRow;
  ctx.move = move;
  const items = await loadItems(db, move.id);
  const copies = items.filter((item) => item.way === "copy");
  // The schedules have a new time and destination.
  await wakeScheduler(db, new Date()).catch(() => {});
  await publishChanged(ctx);
  const still = items.filter((item) => item.way === "bring" && item.state !== "done");
  // Whoever watches a server that came along from the old workspace is cut off.
  for (const id of new Set(still.flatMap((item) => item.from_server_id ?? []))) {
    services.runners.disconnect(id);
  }
  // Nothing of these stopped, so they are only let go of.
  await letGo(
    db,
    log,
    move.id,
    move.to_workspace_id,
    still.map((item) => item.service_id),
  );
  for (const item of still) await setItem(db, item, { state: "done" });
  await leaveOldServers(ctx, copies);
  await newAddresses(ctx, copies);
  for (const group of [2, 1, 0]) {
    await deployGroup(
      ctx,
      copies.filter((item) => stopRank(item.kind) === group),
    );
  }
  await clean(ctx, await loadItems(db, move.id));
  await endMove(db, move.id, "done");
}

/** The old workspace's zones the switch changed are published once, as they are now. */
async function publishChanged(ctx: Ctx): Promise<void> {
  const { services, move, log } = ctx;
  if (move.zones.length === 0) return;
  try {
    await publishZones(services, move.zones);
  } catch (error) {
    if (stopping(ctx, error)) throw error;
    // The zone itself says so, on the page where it can be applied again.
    log.warn("a zone wasn't published after a move", { reason: reasonOf(error) });
  }
  await services.db
    .updateTable("project_move")
    .set({ zones: "[]" })
    .where("id", "=", move.id)
    .execute();
}

/** Takes the copied services off the servers they left; their data there stays for now. */
async function leaveOldServers(ctx: Ctx, copies: readonly MoveItemRow[]): Promise<void> {
  const { services, move, signal } = ctx;
  for (const item of copies) {
    if (item.state !== "copied") continue;
    try {
      const notes = await takeOffServer(
        services,
        {
          serviceId: item.service_id,
          kind: item.kind,
          appName: item.app_name,
          serverId: item.from_server_id,
        },
        signal,
      );
      await addNotes(services.db, move.id, notes);
    } catch (error) {
      if (stopping(ctx, error)) throw error;
      // The new copy needs the addresses, so its old routes go even when the server is away.
      const routes = await services.db
        .selectFrom("router_route")
        .select(["target", "key"])
        .where("target", "=", targetOf(item.from_server_id))
        .where("key", "like", `${routePrefix(item.service_id)}%`)
        .execute();
      for (const route of routes) {
        await dropRoute(services, route.target, route.key).catch(() => {});
      }
      await addNotes(services.db, move.id, [
        `The stopped containers of ${item.service_name} may still be on ${await serverName(services, item.from_server_id)}: ${reasonOf(error)}`,
      ]);
    }
  }
  const targets = new Set(copies.flatMap((item) => item.to_server_id ?? []));
  for (const target of targets) {
    await pushUploads(services, target).catch((error) => {
      ctx.log.warn("uploaded certificates weren't sent after a move", {
        target,
        reason: reasonOf(error),
      });
    });
  }
}

/** Automatic addresses are under the server's own name, so a copied service gets new ones. */
async function newAddresses(ctx: Ctx, copies: readonly MoveItemRow[]): Promise<void> {
  const { services, move } = ctx;
  for (const item of copies) {
    if (item.state !== "copied") continue;
    const rows = (await services.db
      .selectFrom("hostname")
      .select(HOSTNAME_COLUMNS)
      .where("service_id", "=", item.service_id)
      .where("automatic", "=", true)
      .execute()) as HostnameRow[];
    if (rows.length === 0) continue;
    const service = (await loadServices(services.db, null, [item.service_id])).get(item.service_id);
    const target = item.to_server_id ? await describeTarget(services, item.to_server_id) : null;
    if (!service || !target) continue;
    const base = await automaticBase(services, service, target, true);
    for (const row of rows) {
      const fits = (one: HostnameRow) => base.kind !== "none" && matchesBase(one, base, service);
      if (fits(row)) continue;
      // Given already, when Nearzero stopped right after it.
      const given = rows.find(
        (one) =>
          fits(one) &&
          one.compose_service === row.compose_service &&
          one.port === row.port &&
          one.path === row.path,
      );
      let note = `${row.host} no longer reaches ${item.service_name}. Add a domain to it.`;
      if (base.kind !== "none") {
        try {
          const fresh =
            given ??
            (
              await assignAutomatic(services, service, base, {
                writeRoute: false,
                createdBy: move.requested_by,
                composeService: row.compose_service,
                port: row.port,
                path: row.path,
              })
            ).row;
          note = `${row.host} is now ${fresh.host}.`;
        } catch (error) {
          if (stopping(ctx, error)) throw error;
          note = `${row.host} no longer reaches ${item.service_name}, and it got no new address: ${reasonOf(error)}`;
        }
      }
      await services.db.deleteFrom("hostname").where("id", "=", row.id).execute();
      await addNotes(services.db, move.id, [note]);
    }
  }
}

async function deployGroup(ctx: Ctx, items: readonly MoveItemRow[]): Promise<void> {
  const { services, move } = ctx;
  const { db } = services;
  const waiting: { item: MoveItemRow; deploymentId: string }[] = [];
  for (const item of items) {
    if (item.state === "done" || item.state === "failed") continue;
    if (item.deployment_id) {
      waiting.push({ item, deploymentId: item.deployment_id });
      continue;
    }
    if (!item.was_running) {
      await letGo(db, ctx.log, move.id, move.to_workspace_id, [item.service_id]);
      await setItem(db, item, { state: "done" });
      continue;
    }
    const push = (await release(db, move.id, [item.service_id])).get(item.service_id) ?? null;
    try {
      const deployment = await deployThere(ctx, item, push);
      await setItem(db, item, { state: "deploying", deployment_id: deployment.id });
      waiting.push({ item, deploymentId: deployment.id });
    } catch (error) {
      if (stopping(ctx, error)) throw error;
      await setItem(db, item, { state: "failed", error: wordsFor(ctx, error) });
    }
    if (push) await pushesDeployed(db, move.id, [item.service_id]);
  }
  for (const { item, deploymentId } of waiting) {
    const outcome = await deployed(ctx, deploymentId);
    await setItem(
      db,
      item,
      outcome === null ? { state: "done" } : { state: "failed", error: outcome },
    );
  }
}

/** What was pushed while the service was held, else the version that ran before the move. */
async function deployThere(
  { services, move }: Ctx,
  item: MoveItemRow,
  push: HeldPush | null,
): Promise<{ id: string }> {
  const ours = { serviceId: item.service_id, workspaceId: move.to_workspace_id ?? "" };
  if (push) {
    try {
      const { deployment } = await requestDeploy(services.db, {
        ...ours,
        trigger: push.trigger,
        requestedBy: null,
        ...(push.title ? { title: push.title } : {}),
        commit: push.commit,
        tag: push.tag,
      });
      return deployment;
    } catch (error) {
      // An earlier version was brought back before the move: that one keeps running.
      if (!(error instanceof PushDeploysPaused)) throw error;
    }
  }
  const { deployment } = await requestDeploy(services.db, {
    ...ours,
    trigger: "redeploy",
    requestedBy: move.requested_by,
    title: "Moved from another workspace",
    ...(item.commit_hash ? { commit: item.commit_hash } : {}),
  });
  return deployment;
}

/** Waits for a deploy to end; null when it is live, else why it isn't. */
async function deployed(ctx: Ctx, deploymentId: string): Promise<string | null> {
  for (;;) {
    if (ctx.signal.aborted) throw new Error("Nearzero is stopping; the move goes on after it.");
    const row = await ctx.services.db
      .selectFrom("deployment")
      .select(["status", "error"])
      .where("id", "=", deploymentId)
      .executeTakeFirst();
    if (!row) return "Its deployment is gone.";
    if (row.status !== "queued" && row.status !== "building") {
      if (row.status === "failed") return row.error ?? "It couldn't be deployed.";
      if (row.status === "cancelled") return "Its deployment was cancelled.";
      return null;
    }
    await Bun.sleep(moveTimes.pollMs);
  }
}

/** The old data goes only when the person asked for that and everything runs in its new place. */
async function clean(ctx: Ctx, items: readonly MoveItemRow[]): Promise<void> {
  const { services, move, signal } = ctx;
  const copies = items.filter((item) => item.way === "copy");
  if (copies.length === 0) return;
  await setPhase(services.db, move.id, "cleaning");
  const failed = copies.filter((item) => item.state === "failed");
  if (failed.length > 0) {
    await addNotes(services.db, move.id, [
      `${listed(failed.map((item) => item.service_name))} moved but ${failed.length === 1 ? "isn't" : "aren't"} running yet. Open ${failed.length === 1 ? "it" : "them"} to see why, then deploy again.`,
    ]);
  }
  for (const from of new Set(copies.map((item) => item.from_server_id))) {
    const here = copies.filter((item) => item.from_server_id === from);
    const pieces = here.flatMap((item) => item.pieces).filter((piece) => piece.copied);
    if (pieces.length === 0) continue;
    const name = await serverName(services, from);
    const what = listed(
      pieces.map((piece) =>
        piece.place.type === "volume" ? piece.place.name : piece.place.project,
      ),
    );
    if (!move.choices.deleteOld || failed.length > 0) {
      await addNotes(services.db, move.id, [
        `The old data is still on ${name}: ${what}. Remove it there once you have checked that everything works.`,
      ]);
      continue;
    }
    const ops = new ServerOps(services, targetOf(from), signal);
    try {
      for (const { place } of pieces) {
        if (place.type === "stack") {
          await ops.command("workdir.remove", { appKey: place.project });
          continue;
        }
        await ops.command("volume.remove", { name: place.name, force: true }).catch((error) => {
          if (error instanceof RunnerCommandError && error.runnerCode === "not_found") return;
          throw error;
        });
      }
    } catch (error) {
      if (stopping(ctx, error)) throw error;
      await addNotes(services.db, move.id, [
        `The old data couldn't be removed from ${name}, so ${what} may still be there: ${reasonOf(error)}`,
      ]);
    }
  }
}
