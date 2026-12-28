import { NEARZERO_LABELS, type ServiceLive } from "@nearzero/shared";
import { sql } from "kysely";
import { saidSilent, unansweredOf } from "../deploys/answers.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import { isSwarmTask, type SeenContainer } from "../runners/ran.ts";
import { restartsGoing } from "../server-setup/server-restart-state.ts";
import type { ControlServices } from "../services.ts";
import { handledNow } from "./handled.ts";

/**
 * How a service that Nearzero left running does right now (spec 5.2): from the containers its
 * server's runner last reported, not from what the last deploy or Stop wrote down. The runner
 * reports within a second or so of a container stopping, so a service that crashes, or whose
 * server restarts, says so on every page that shows it.
 */

/** How long a server may be away before its services say so: runners reconnect by themselves. */
export const OFFLINE_AFTER_MS = 60_000;

/**
 * A service by its containers. A Compose stack is down when any of its containers stopped with
 * an error, as its deploy counts it: one that ran to its end (a migration, exit code 0) is done,
 * what Swarm left behind when it replaced a container doesn't count, and neither does one that
 * somebody stopped by itself (`leftStopped`).
 */
export function containersLive(
  all: readonly SeenContainer[],
  serviceId: string,
  kind: string,
  leftStopped: readonly string[] = [],
): Extract<ServiceLive, "up" | "starting" | "unhealthy" | "down"> {
  const containers = all.filter(
    (item) =>
      item.labels[NEARZERO_LABELS.service] === serviceId &&
      (item.state === "running" || (!isSwarmTask(item) && !leftStopped.includes(item.id))),
  );
  const running = containers.filter((item) => item.state === "running");
  const crashed = containers.some(
    (item) =>
      item.state === "restarting" ||
      (kind === "compose" &&
        (item.state === "dead" ||
          (item.state === "exited" && !/^Exited \(0\)/i.test(item.status)))),
  );
  if (running.length === 0 || crashed) return "down";
  if (running.some((item) => /\(unhealthy\)/i.test(item.status))) return "unhealthy";
  if (running.some((item) => /\(health: starting\)/i.test(item.status))) return "starting";
  return "up";
}

export interface LiveRow {
  id: string;
  kind: string;
  status: string;
  server_id: string | null;
  moving_id?: string | null;
}

/**
 * How each service does now. Only those Nearzero left running have an answer: one that was
 * stopped, never deployed, is being deployed or is on its way to another workspace is what its
 * status says. One whose server hasn't reported yet has none either, nor one that somebody is
 * starting or stopping right now.
 */
export async function liveOf(
  services: Pick<ControlServices, "db" | "runners">,
  rows: readonly LiveRow[],
): Promise<Map<string, ServiceLive>> {
  const out = new Map<string, ServiceLive>();
  const running = rows.filter((row) => row.status === "running" && !row.moving_id);
  if (running.length === 0) return out;
  const targetOf = (row: LiveRow) => row.server_id ?? HOST_TARGET;
  const targets = [...new Set(running.map(targetOf))];
  const { runners } = services;
  const [restarts, away] = await Promise.all([
    restartsGoing(services.db, targets),
    longAway(
      services,
      targets.filter((target) => !runners.isOnline(target)),
    ),
  ]);
  const [stopped, unanswered] = await Promise.all([
    leftStopped(
      services.db,
      running.filter((row) => row.kind === "compose").map((row) => row.id),
    ),
    unansweredOf(
      services.db,
      running
        .filter((row) => row.kind === "application" || row.kind === "compose")
        .map((row) => row.id),
    ),
  ]);
  for (const row of running) {
    const target = targetOf(row);
    const step = restarts.get(target);
    if (step === "stopping" || step === "waiting") {
      out.set(row.id, "restarting");
      continue;
    }
    if (!runners.isOnline(target)) {
      if (step) out.set(row.id, "restarting");
      else if (away.has(target)) out.set(row.id, "offline");
      continue;
    }
    const state = runners.state(target);
    if (!state) continue;
    const own = handledNow(row.id, state.receivedAt);
    if (own === "going") continue;
    // Its containers go with Docker, and the runner can't see them any more.
    let live: ServiceLive = state.checks.docker
      ? containersLive(state.containers, row.id, row.kind, stopped.get(row.id))
      : "down";
    // Its container runs, but nobody answers at its address (spec 60.10).
    const silent = live === "up" ? unanswered.get(row.id) : undefined;
    if (silent) {
      if (saidSilent(silent)) live = "silent";
      else if (silent.fromDeploy) live = "starting";
    }
    // The server is back and its services are being started again, or this one just was.
    out.set(row.id, live === "down" && (step || own === "settling") ? "starting" : live);
  }
  return out;
}

/** The containers somebody stopped one by one, of the Compose services that have any. */
export async function leftStopped(
  db: ControlServices["db"],
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .selectFrom("service")
    .select(["id", "left_stopped"])
    .where("id", "in", [...ids])
    .where(sql<boolean>`left_stopped <> '[]'::jsonb`)
    .execute();
  return new Map(rows.map((row) => [row.id, row.left_stopped]));
}

/** The targets whose runner has been away for more than a moment. */
async function longAway(
  services: Pick<ControlServices, "db" | "runners">,
  targets: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  // Nearzero itself just started: every runner is on its way back.
  if (targets.length === 0 || Date.now() - services.runners.startedAt < OFFLINE_AFTER_MS) {
    return out;
  }
  const rows = await services.db
    .selectFrom("runner")
    .select(["server_id", "last_seen_at", "disconnected_at"])
    .where("revoked_at", "is", null)
    .where(
      sql<boolean>`coalesce(server_id::text, ${HOST_TARGET}) = any(${sql.val([...targets])}::text[])`,
    )
    .execute();
  const last = new Map(
    rows.map((row) => [
      row.server_id ?? HOST_TARGET,
      Math.max(row.last_seen_at?.getTime() ?? 0, row.disconnected_at?.getTime() ?? 0),
    ]),
  );
  for (const target of targets) {
    if (Date.now() - (last.get(target) ?? 0) >= OFFLINE_AFTER_MS) out.add(target);
  }
  return out;
}
