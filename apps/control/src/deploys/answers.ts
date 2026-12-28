import { type ListeningSocket, NEARZERO_LABELS, type RouteSpec } from "@nearzero/shared";
import { type RawBuilder, sql } from "kysely";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { defineJob } from "../jobs/definition.ts";
import { JobQueue } from "../jobs/queue.ts";
import { type Logger, silentLogger } from "../log.ts";
import { upsertRoute } from "../routing/routes.ts";
import { HOST_TARGET } from "../runners/hub.ts";
import { Cancelled, ServerOps } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import { appSockets, isLoopback } from "./listen-check.ts";
import { DeployLog } from "./log.ts";
import { routePrefix } from "./route-keys.ts";
import { savedRoutes } from "./routes-back.ts";

/**
 * Apps that run but answer nobody (spec 60.10). A deploy goes live without an app that listens
 * when it is a first version whose wait ended, or when the version before accepted no
 * connections either: it may be a worker, so neither fails (32.29a). Its address shows Bad
 * Gateway meanwhile, so the service says "Not answering", not "Running", and Nearzero keeps
 * looking: a few times in the first two minutes, then every minute. Once the app listens where
 * traffic goes, it says Running. When it listens on one other port and nobody typed a port,
 * traffic is sent there, as the deploy itself would have done.
 *
 * Every other running app with an address is looked at now and then too, and soon after it is
 * given one, so an app that stopped listening while its container runs on doesn't say Running.
 * Its traffic is never sent elsewhere: the port left open may be one that isn't for visitors.
 *
 * A Compose stack is looked at the same way (spec 63.3): each address leads to one of its services,
 * and that service's container is asked. Which port it goes to is written with the address, so a
 * stack's traffic is never sent elsewhere either.
 */

export interface Unanswered {
  /** The ports its addresses send traffic to where nothing accepts connections. */
  ports: number[];
  /** The ports it does accept connections on. */
  listening: number[];
  /** The ports it listens on only inside its own container (127.0.0.1). */
  inside: number[];
  /** ISO time: since when, as far as known. */
  since: string;
  /** Whether it hasn't answered since its deploy: only then may its traffic go to another port. */
  fromDeploy: boolean;
}

/** What one look at an app's sockets says. */
type Gap = Pick<Unanswered, "ports" | "listening" | "inside">;

/** Nothing listens anywhere yet. */
export const NOBODY_YET: Omit<Unanswered, "since"> = {
  ports: [],
  listening: [],
  inside: [],
  fromDeploy: true,
};

export const ANSWERS_JOB = "deploys.answers";

/** For this long an app may still be starting after its deploy before it is said not to answer. */
const SILENT_AFTER_MS = 60_000;

/**
 * An app that answered before is said not to answer only once a second look, a minute after the
 * first, found the same: the first may have met it while it was starting again.
 */
const SILENT_AGAIN_AFTER_MS = 90_000;

/** Whether an app without an answer has been so for long enough to say it. */
export function saidSilent(unanswered: Unanswered, now = Date.now()): boolean {
  const after = unanswered.fromDeploy ? SILENT_AFTER_MS : SILENT_AGAIN_AFTER_MS;
  return now - Date.parse(unanswered.since) >= after;
}

/** How long after the last look the next one comes; after these, the minute's tick looks. */
export const answerLooks = { delaysMs: [5_000, 10_000, 15_000, 30_000, 60_000] };

/** One silent for longer than this is most likely a worker: it is looked at now and then. */
const RARELY_AFTER_MS = 60 * 60_000;

/** "Now and then": each app in one minute of every eight, so a tick asks only some of them. */
const TURNS = 8;

/** A server that takes longer than this to answer for its apps is asked again next minute. */
const SERVER_MS = 20_000;

/** One app that takes longer than this doesn't hold up the others of its server. */
export const answerWait = { appMs: 5_000 };

const portsOf = (sockets: readonly ListeningSocket[]) =>
  [...new Set(sockets.map((item) => item.port))].sort((a, b) => a - b);

/** What the routed ports find in a container with these sockets; null when each is answered. */
export function gapOf(sockets: readonly ListeningSocket[], routed: readonly number[]): Gap | null {
  const own = appSockets(sockets);
  const listening = portsOf(own.filter((item) => !isLoopback(item.address)));
  const ports = [...new Set(routed)]
    .filter((port) => !listening.includes(port))
    .sort((a, b) => a - b);
  if (ports.length === 0) return null;
  const inside = portsOf(own.filter((item) => isLoopback(item.address)));
  return { ports, listening, inside: inside.filter((port) => !listening.includes(port)) };
}

/** Saves what a deploy left unanswered, and looks again soon. */
export async function noteUnanswered(
  db: Db,
  deploymentId: string,
  unanswered: Unanswered,
): Promise<void> {
  await db
    .updateTable("deployment")
    .set({ unanswered: JSON.stringify(unanswered) })
    .where("id", "=", deploymentId)
    .execute();
  await planLook(db, deploymentId, 0);
}

/** A start of the same version: it gets its first minute again, and is looked at soon. */
export async function startedAgain(db: Db, deploymentId: string): Promise<void> {
  const row = await db
    .updateTable("deployment")
    .set({
      unanswered: sql<string>`unanswered || jsonb_build_object('since', ${new Date().toISOString()}::text)`,
    })
    .where("id", "=", deploymentId)
    .where("unanswered", "is not", null)
    .executeTakeFirst();
  if (row.numUpdatedRows > 0n) await planLook(db, deploymentId, 0);
}

/** An app was given an address while it runs: whether it answers there is looked at soon. */
export async function givenAddress(db: Db, serviceId: string): Promise<void> {
  const row = await db
    .selectFrom("deployment")
    .select("id")
    .where("service_id", "=", serviceId)
    .where("service_kind", "in", ["application", "compose"])
    .where("status", "=", "active")
    .executeTakeFirst();
  if (row) await planLook(db, row.id, 0);
}

async function planLook(db: Db, deploymentId: string, look: number): Promise<void> {
  const delayMs = answerLooks.delaysMs[look];
  if (delayMs === undefined) return;
  await new JobQueue(db, { workerId: "scheduler" }).enqueue({
    kind: ANSWERS_JOB,
    payload: { deploymentId, look },
    maxAttempts: 2,
    delayMs,
    idempotencyKey: `answers:${deploymentId}:${look}:${Date.now()}`,
  });
}

/** What the running versions of these services leave unanswered; nothing without an address. */
export async function unansweredOf(
  db: Db,
  serviceIds: readonly string[],
): Promise<Map<string, Unanswered>> {
  if (serviceIds.length === 0) return new Map();
  const rows = await db
    .selectFrom("deployment")
    .select(["service_id", "unanswered"])
    .where("service_id", "in", [...serviceIds])
    .where("status", "=", "active")
    .where("unanswered", "is not", null)
    .where(hasRoute(sql.ref("deployment.service_id")))
    .execute();
  return new Map(
    rows.map((row) => [row.service_id as string, row.unanswered as unknown as Unanswered]),
  );
}

/** Whether any of a service's addresses is on a router. */
function hasRoute(serviceId: RawBuilder<unknown>) {
  return sql<boolean>`exists (select 1 from router_route r where r.key like 's-' || ${serviceId}::text || '-%')`;
}

type Services = Pick<ControlServices, "db" | "runners"> & { log?: Logger };

interface Waiting {
  id: string;
  service_id: string;
  kind: string;
  server_id: string | null;
  unanswered: Unanswered | null;
  automatic: boolean;
}

/** The running versions of apps that have an address. */
function reachable(db: Db) {
  return db
    .selectFrom("deployment as d")
    .innerJoin("service as s", "s.id", "d.service_id")
    .select([
      "d.id",
      "s.id as service_id",
      "s.kind",
      "s.server_id",
      "d.unanswered",
      sql<boolean>`coalesce(s.settings -> 'servicePortAuto' = 'true'::jsonb, false)`.as(
        "automatic",
      ),
    ])
    .where("d.status", "=", "active")
    .where("s.kind", "in", ["application", "compose"])
    .where("s.status", "=", "running")
    .where("s.deleting_run_id", "is", null)
    .where("s.moving_id", "is", null)
    .where(hasRoute(sql.ref("s.id")));
}

/**
 * What a stack's addresses find: each leads to one inner service's container. Not readable when
 * no container is one an address leads to, so nothing can be told. The containers come from the
 * server itself: its own reports carry Nearzero's labels only, not Compose's.
 */
async function stackGap(
  ops: ServerOps,
  containers: readonly { id: string; labels: Record<string, string> }[],
  specs: readonly RouteSpec[],
): Promise<{ readable: boolean; gap: Gap | null }> {
  const gaps: Gap[] = [];
  let matched = false;
  for (const container of containers) {
    const inner = container.labels["com.docker.compose.service"]?.toLowerCase();
    // An address reaches a stack's service by "<app name>-<service>" (compose-runtime/render.ts).
    const own = inner
      ? specs.filter(
          (spec) =>
            spec.upstream.host === `${container.labels["com.docker.compose.project"]}-${inner}`,
        )
      : [];
    if (own.length === 0) continue;
    matched = true;
    const answer = await ops.listening(container.id);
    if (!answer.readable) return { readable: false, gap: null };
    const gap = gapOf(
      answer.sockets,
      own.map((spec) => spec.upstream.port),
    );
    if (gap) gaps.push(gap);
  }
  const all = (of: (gap: Gap) => number[]) => [...new Set(gaps.flatMap(of))].sort((a, b) => a - b);
  return {
    readable: matched,
    gap:
      gaps.length === 0
        ? null
        : {
            ports: all((gap) => gap.ports),
            listening: all((gap) => gap.listening),
            inside: all((gap) => gap.inside),
          },
  };
}

/**
 * A stack that just went live: what its addresses don't find yet, noted so it is looked at soon
 * again, or null when they are answered (or that can't be told). It never fails the deploy.
 */
export async function stackAnswers(
  services: ControlServices,
  ops: ServerOps,
  serviceId: string,
  deploymentId: string,
): Promise<Gap | null> {
  try {
    const containers = (await ops.serviceContainers(serviceId)).filter(
      (item) =>
        item.state === "running" && item.labels[NEARZERO_LABELS.deployment] === deploymentId,
    );
    const routes = await savedRoutes(services.db, ops.target, serviceId);
    const { gap } = await stackGap(ops, containers, [...routes.values()]);
    if (gap) {
      await noteUnanswered(services.db, deploymentId, {
        ...gap,
        since: new Date().toISOString(),
        fromDeploy: true,
      });
    }
    return gap;
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    return null;
  }
}

/** One look at an app: whether its addresses are answered now, null when that can't be told. */
async function lookAt(
  services: Services,
  app: Waiting,
  signal = AbortSignal.timeout(SERVER_MS),
): Promise<boolean | null> {
  const { db, runners } = services;
  const target = app.server_id ?? HOST_TARGET;
  if (!runners.isOnline(target)) return null;
  const containers = (runners.state(target)?.containers ?? []).filter(
    (item) =>
      item.state === "running" &&
      item.labels[NEARZERO_LABELS.service] === app.service_id &&
      item.labels[NEARZERO_LABELS.deployment] === app.id,
  );
  const [container] = containers;
  if (!container) return null;
  const readRoutes = async () =>
    (
      await db
        .selectFrom("router_route")
        .select(["key", "spec"])
        .where("target", "=", target)
        .where("key", "like", `${routePrefix(app.service_id)}%`)
        .execute()
    ).map((row) => ({ key: row.key, spec: row.spec as unknown as RouteSpec }));
  /** The addresses whose port somebody chose. */
  const fixedKeys = async () =>
    new Set(
      (
        await db
          .selectFrom("hostname")
          .select("route_key")
          .where("service_id", "=", app.service_id)
          .where("target", "=", target)
          .where("port", "is not", null)
          .execute()
      ).map((row) => row.route_key),
    );
  const settle = async (unanswered: Unanswered | null) => {
    await db
      .updateTable("deployment")
      .set({ unanswered: unanswered && JSON.stringify(unanswered) })
      .where("id", "=", app.id)
      .execute();
    return unanswered === null;
  };
  const specs = await readRoutes();
  if (specs.length === 0) return null;

  const ops = new ServerOps(services as ControlServices, target, signal);
  if (app.kind === "compose") {
    const running = new Set(containers.map((item) => item.id));
    const { readable, gap } = await stackGap(
      ops,
      (await ops.serviceContainers(app.service_id)).filter((item) => running.has(item.id)),
      specs.map(({ spec }) => spec),
    );
    if (!readable) return null;
    if (!gap) return app.unanswered ? settle(null) : true;
    return settle({
      since: new Date().toISOString(),
      fromDeploy: false,
      ...app.unanswered,
      ...gap,
    });
  }
  const answer = await ops.listening(container.id);
  if (!answer.readable) return null;
  const gap = gapOf(
    answer.sockets,
    specs.map(({ spec }) => spec.upstream.port),
  );
  const before = app.unanswered;
  if (!gap) return before ? settle(null) : true;
  if (!before) return settle({ ...gap, since: new Date().toISOString(), fromDeploy: false });
  const next: Unanswered = { ...before, ...gap };

  // It listens on one other port, and did at the last look too (not a debugger's port that opens
  // before the web server's): traffic goes there, unless somebody chose the port.
  const [only] = gap.listening;
  const steady = gap.listening.length === 1 && before.listening.join() === String(only);
  const fixed = await fixedKeys();
  const movable = specs.filter(
    ({ key, spec }) => gap.ports.includes(spec.upstream.port) && !fixed.has(key),
  );
  const mayMove = before.fromDeploy && app.automatic && movable.length > 0;
  if (only === undefined || !steady || !mayMove) return settle(next);
  const open = await db
    .selectFrom("deployment")
    .select("id")
    .where("service_id", "=", app.service_id)
    .where("status", "in", ["queued", "building"])
    .executeTakeFirst();
  if (open) return settle(next);
  // Reading the sockets took a while: a port somebody chose meanwhile stays, and so does every
  // address as it is now, or its absence.
  const chosen = await db
    .updateTable("service")
    .set({
      settings: sql`coalesce(settings, '{}'::jsonb) || jsonb_build_object('servicePort', ${only}::int, 'servicePortSource', 'listening'::text)`,
      updated_at: new Date(),
    })
    .where("id", "=", app.service_id)
    .where(sql<boolean>`settings -> 'servicePortAuto' = 'true'::jsonb`)
    .executeTakeFirst();
  if (chosen.numUpdatedRows === 0n) return settle(next);
  const left: number[] = [];
  const [current, chosenPorts] = await Promise.all([readRoutes(), fixedKeys()]);
  for (const { key, spec } of current) {
    if (!gap.ports.includes(spec.upstream.port)) continue;
    if (chosenPorts.has(key)) left.push(spec.upstream.port);
    else {
      await upsertRoute(services as ControlServices, target, {
        ...spec,
        upstream: { ...spec.upstream, port: only },
      });
    }
  }
  (services.log ?? silentLogger).info("an app's traffic was sent to the port it listens on", {
    serviceId: app.service_id,
    port: only,
  });
  const log = await DeployLog.open(db, app.id);
  log.line(
    `The app listens on port ${only}, not ${gap.ports.join(" or ")}, so its visitors are sent to port ${only} now.`,
  );
  await log.flush();
  const rest = gapOf(answer.sockets, left);
  return settle(rest && { ...before, ...rest });
}

/**
 * The minute's look: at every app that wasn't answering, and at some of the others. Servers are
 * asked side by side, and one that is slow to answer never holds up the rest.
 */
export async function watchAnswers(services: Services, now = Date.now()): Promise<void> {
  const turn = Math.floor(now / 60_000) % TURNS;
  const recently = new Date(now - RARELY_AFTER_MS).toISOString();
  const rows = (await reachable(services.db)
    .where(
      sql<boolean>`((hashtext(s.id::text) & ${TURNS - 1}) = ${turn} or d.unanswered ->> 'since' > ${recently})`,
    )
    .execute()) as unknown as Waiting[];
  const servers = new Map<string | null, Waiting[]>();
  for (const row of rows) {
    const apps = servers.get(row.server_id);
    if (apps) apps.push(row);
    else servers.set(row.server_id, [row]);
  }
  await Promise.all(
    [...servers.values()].map(async (apps) => {
      const signal = AbortSignal.timeout(SERVER_MS);
      // In another order each time, so when time runs out it isn't always the same ones left.
      for (const app of shuffled(apps)) {
        try {
          await lookAt(
            services,
            app,
            AbortSignal.any([signal, AbortSignal.timeout(answerWait.appMs)]),
          );
        } catch (error) {
          if (signal.aborted) return;
          (services.log ?? silentLogger).warn(
            "couldn't look whether an app answers; trying again next time",
            { serviceId: app.service_id, error },
          );
        }
      }
    }),
  );
}

function shuffled<T>(items: readonly T[]): T[] {
  return items
    .map((item) => ({ item, at: Math.random() }))
    .sort((a, b) => a.at - b.at)
    .map(({ item }) => item);
}

export function answersJob(services: ControlServices) {
  return defineJob({
    kind: ANSWERS_JOB,
    payload: z.object({ deploymentId: z.string().uuid(), look: z.number().int().min(0) }),
    maxAttempts: 2,
    lane: "schedule",
    async run({ deploymentId, look }, { db }) {
      const app = (await reachable(db)
        .where("d.id", "=", deploymentId)
        .executeTakeFirst()) as unknown as Waiting | undefined;
      if (!app) return;
      const answered = await lookAt(services, app);
      if (answered !== true) await planLook(db, deploymentId, look + 1);
    },
  });
}
