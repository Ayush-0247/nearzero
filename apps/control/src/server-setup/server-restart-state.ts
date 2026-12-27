import {
  NEARZERO_LABELS,
  SERVER_RESTART_TEXT,
  type ServerRestartStep,
  type ServerRestartView,
} from "@nearzero/shared";
import { sql } from "kysely";
import type { WorkspaceAccess } from "../access/grants.ts";
import type { Db } from "../db/database.ts";
import type { Logger } from "../log.ts";
import { serviceTarget } from "../projects/objects.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import {
  isHealthy,
  type RestartContainer,
  readContainers,
  type SeenContainer,
} from "../runners/ran.ts";
import type { ControlServices } from "../services.ts";
import "./tables.ts";

/**
 * A server's restarts from Nearzero as they are stored (spec 46.7): whether one is going, which
 * containers are back, and what a reader is shown. Apart from server-restart.ts so the server
 * list, deploys and setup can read them without the job.
 */

function up(container: SeenContainer, healthy: boolean): boolean {
  return container.state === "running" && (!healthy || isHealthy(container));
}

/**
 * The containers that ran before and aren't back up. One whose container is gone (Swarm makes new
 * ones, and so does a deploy) is back when its service runs another one in its place. One that a
 * deploy was replacing when the server went down is never back while the container of that deploy
 * runs: both use the same data. One that Nearzero didn't create and that is gone was meant to go: a
 * `docker run --rm`, or someone removed it; and what Swarm runs of those is Swarm's to start.
 */
export function stillDown(
  before: readonly RestartContainer[],
  now: readonly SeenContainer[],
): RestartContainer[] {
  const byId = new Map(now.map((item) => [item.id, item]));
  const known = new Set(before.map((item) => item.id));
  const spare = new Map<string, number>();
  const deploys = new Map<string, Set<string>>();
  for (const item of now) {
    const service = item.labels[NEARZERO_LABELS.service];
    const deploy = item.labels[NEARZERO_LABELS.deployment];
    if (service && deploy && item.state === "running") {
      deploys.set(service, (deploys.get(service) ?? new Set()).add(deploy));
    }
    if (!service || known.has(item.id) || !up(item, true)) continue;
    spare.set(service, (spare.get(service) ?? 0) + 1);
  }
  return before.filter((item) => {
    const same = byId.get(item.id);
    if (same && up(same, item.healthy)) return false;
    if (item.service === null) return same !== undefined && !item.swarm;
    const deploy = same?.labels[NEARZERO_LABELS.deployment];
    if (deploy && [...(deploys.get(item.service) ?? [])].some((other) => other !== deploy)) {
      return false;
    }
    // A replacement counts for one that is gone, and for one a deploy left stopped behind it.
    const left = spare.get(item.service) ?? 0;
    if (left === 0) return true;
    spare.set(item.service, left - 1);
    return false;
  });
}

/** A restart nothing was heard from for this long, with its job gone, has stopped. */
const STALLED_MS = 10 * 60_000;

/**
 * Whether a server restarts now (deploys, setup and updates wait for it). One whose job is gone
 * holds nothing: it ends here first.
 */
export async function serverRestarting(db: Db, target: string, log?: Logger): Promise<boolean> {
  const row = await db
    .selectFrom("server_restart as r")
    .leftJoin("job as j", "j.id", "r.job_id")
    .select(["r.id", "r.updated_at", "j.state as job_state"])
    .where("r.target", "=", target)
    .where("r.state", "=", "running")
    .executeTakeFirst();
  if (!row) return false;
  const alive = row.job_state === "queued" || row.job_state === "running";
  if (alive || Date.now() - row.updated_at.getTime() < STALLED_MS) return true;
  await db
    .updateTable("server_restart")
    .set({
      state: "failed",
      failure_kind: "stalled",
      reason: SERVER_RESTART_TEXT.stalled,
      finished_at: new Date(),
      updated_at: new Date(),
    })
    .where("id", "=", row.id)
    .where("state", "=", "running")
    .execute();
  log?.warn("a server's restart stopped reporting", { target });
  return false;
}

/** The targets that restart now, and where each is. Reads alone: {@link serverRestarting} ends. */
export async function restartsGoing(
  db: Db,
  targets: readonly string[],
): Promise<Map<string, ServerRestartStep>> {
  if (targets.length === 0) return new Map();
  const rows = await db
    .selectFrom("server_restart as r")
    .leftJoin("job as j", "j.id", "r.job_id")
    .select(["r.target", "r.step", "r.updated_at", "j.state as job_state"])
    .where("r.target", "in", [...targets])
    .where("r.state", "=", "running")
    .execute();
  return new Map(
    rows
      .filter(
        (row) =>
          row.job_state === "queued" ||
          row.job_state === "running" ||
          Date.now() - row.updated_at.getTime() < STALLED_MS,
      )
      .map((row) => [row.target, row.step]),
  );
}

/**
 * A restart that couldn't be made is shown this long; the button is still there after it. So is a
 * container Nearzero didn't create that stayed down: whether it should run, only its owner knows.
 */
const SHOWN_MS = 24 * 3_600_000;

/** Who may restart it: the host's restart is its administrators' (46.7). */
function mayManage(viewer: WorkspaceAccess | undefined, target: string): boolean {
  if (!viewer) return true;
  return target === HOST_TARGET
    ? viewer.can("host.manage")
    : viewer.can("server.manage", { kind: "server", id: target });
}

/**
 * Each target's last restart, as `viewer` may see it: services they weren't given are neither
 * named nor counted (32.13). What is still down is compared with what runs now, so a service that
 * came back later, or that someone stopped or deleted since, leaves the list by itself. Containers
 * Nearzero didn't create are for who may restart the server.
 */
export async function restartViews(
  services: Pick<ControlServices, "db" | "runners">,
  targets: readonly string[],
  viewer?: WorkspaceAccess,
): Promise<Map<string, ServerRestartView>> {
  const found = new Map<string, ServerRestartView>();
  if (targets.length === 0) return found;
  const rows = await services.db
    .selectFrom("server_restart")
    .selectAll()
    .distinctOn("target")
    .where("target", "in", [...targets])
    .orderBy("target")
    .orderBy("created_at", "desc")
    .execute();
  if (rows.length === 0) return found;
  const ids = new Set(
    rows.flatMap((row) => readContainers(row.containers).flatMap((item) => item.service ?? [])),
  );
  const placed =
    ids.size === 0
      ? []
      : await services.db
          .selectFrom("service")
          .select([
            "id",
            "name",
            "status",
            "server_id",
            "project_id",
            "environment_id",
            "workspace_id",
          ])
          .where(sql<boolean>`id::text = any(${sql.val([...ids])}::text[])`)
          .execute();
  const seen = new Map(
    placed
      // Nearzero's own server runs services of several workspaces; each reads of its own.
      .filter(
        (service) =>
          !viewer ||
          (service.workspace_id === viewer.workspaceId &&
            viewer.can("service.see", serviceTarget(service))),
      )
      .map((service) => [service.id, service]),
  );
  for (const row of rows) {
    const online = services.runners.isOnline(row.target);
    const away = row.state === "failed" && row.failure_kind === "no_return";
    // Back after all: its services are being checked (server-restart.ts, onServerBack).
    if (away && online) continue;
    const ended = row.finished_at?.getTime() ?? 0;
    if (row.state === "failed" && !away && Date.now() - ended > SHOWN_MS) continue;
    const now = online ? (services.runners.state(row.target)?.containers ?? null) : null;
    // Counted among all that ran before, so a service's others never stand in for the one down.
    const left = new Set(readContainers(row.down).map((item) => item.id));
    const before = readContainers(row.containers);
    // One that is gone since, a `docker run --rm`, isn't counted among those that run again.
    const here = now && new Set(now.map((item) => item.id));
    const others = mayManage(viewer, row.target)
      ? before.filter((item) => item.service === null && (!here || here.has(item.id)))
      : [];
    const still = (now ? stillDown(before, now) : before).filter((item) => left.has(item.id));
    const down = new Set(
      still
        .flatMap((item) => item.service ?? [])
        .filter((id) => ["running", "failed"].includes(seen.get(id)?.status ?? "")),
    );
    const othersDown =
      others.length > 0 && Date.now() - ended <= SHOWN_MS
        ? still.flatMap((item) => (item.service === null ? [item.name] : []))
        : [];
    const byName = (a: string, b: string) => a.localeCompare(b);
    found.set(row.target, {
      state: row.state === "running" ? "restarting" : row.state === "failed" ? "failed" : "done",
      step: row.state === "running" ? row.step : null,
      at: row.created_at.toISOString(),
      finishedAt: row.finished_at?.toISOString() ?? null,
      services: new Set(before.flatMap((item) => item.service ?? []).filter((id) => seen.has(id)))
        .size,
      others: others.length,
      down: [
        ...[...down].map((id) => seen.get(id)?.name ?? "").sort(byName),
        ...othersDown.sort(byName),
      ],
      error: row.state === "failed" && !away ? row.reason : null,
      away,
    });
  }
  return found;
}
