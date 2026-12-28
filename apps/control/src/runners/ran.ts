import { NEARZERO_LABELS } from "@nearzero/shared";

/**
 * What ran on a server before it restarted (spec 46.7), as it is noted before a restart Nearzero
 * makes and with every report of a runner, for the restarts it doesn't make.
 */

/** A container that ran before a restart. */
export interface RestartContainer {
  id: string;
  /** Its service; null for a container Nearzero didn't create. */
  service: string | null;
  name: string;
  /** It had a health check that passed, or none at all. */
  healthy: boolean;
  /** Swarm starts its own, as new containers. */
  swarm: boolean;
}

/** What is known of a container now: a `container.list` answer, or the runner's last state. */
export interface SeenContainer {
  id: string;
  name: string;
  state: string;
  status: string;
  labels: Record<string, string>;
}

const SWARM_TASK = "com.docker.swarm.task.id";

/** Failing its health check, or not through its first one yet. */
const NOT_HEALTHY = /\((unhealthy|health: starting)\)/i;

export function isHealthy(container: Pick<SeenContainer, "status">): boolean {
  return !NOT_HEALTHY.test(container.status);
}

/** "shop_web.1.<task id>", or by node: how Swarm names them, and nothing else does. */
const SWARM_NAME = /\.[0-9a-z]+\.[0-9a-z]{25}$/;

/** By its name too: a runner's report carries Nearzero's own labels alone. */
export function isSwarmTask(container: Pick<SeenContainer, "labels" | "name">): boolean {
  return container.labels[SWARM_TASK] !== undefined || SWARM_NAME.test(container.name);
}

/**
 * The containers that run, Nearzero's own aside (its router, a build, a command before going
 * live): the services' ones, and with `others` those Nearzero didn't create too.
 */
export function runningContainers(
  list: readonly SeenContainer[],
  options: { others: boolean },
): RestartContainer[] {
  return list.flatMap((item) => {
    const service = item.labels[NEARZERO_LABELS.service] || null;
    if (item.state !== "running" || item.labels[NEARZERO_LABELS.component]) return [];
    // Anything else of Nearzero's that isn't a service's: a helper for one piece of work.
    if (!service && Object.keys(item.labels).some((key) => key.startsWith("dev.nearzero."))) {
      return [];
    }
    if (!service && !options.others) return [];
    return [
      {
        id: item.id,
        service,
        name: item.name,
        healthy: isHealthy(item),
        swarm: isSwarmTask(item),
      },
    ];
  });
}

/** How long a container that stopped still counts as running: a server going down stops it first. */
export const RAN_KEPT_MS = 60_000;

/** What ran on each server lately, from its runner's reports. */
export class RanLately {
  readonly #targets = new Map<string, Map<string, { item: RestartContainer; at: number }>>();
  /** The containers Nearzero stopped lately, by id. */
  readonly #stopped = new Map<string, number>();

  /** Takes a report in, and returns what ran within the last minute. */
  report(target: string, list: readonly SeenContainer[], now = Date.now()): RestartContainer[] {
    const known = this.#targets.get(target) ?? new Map();
    this.#targets.set(target, known);
    const present = new Set(list.map((item) => item.id));
    for (const [id, at] of this.#stopped) {
      if (now - at > 2 * RAN_KEPT_MS) this.#stopped.delete(id);
    }
    for (const item of runningContainers(list, { others: false })) {
      // Still stopping, or a report from just before it.
      if (!this.#stopped.has(item.id)) known.set(item.id, { item, at: now });
    }
    for (const [id, entry] of known) {
      // A container that was removed was replaced or deleted: it can't run again.
      if (!present.has(id) || now - entry.at > RAN_KEPT_MS) known.delete(id);
    }
    return [...known.values()].map((entry) => entry.item);
  }

  /**
   * Nearzero stops this container, for a deploy or because somebody asked: it isn't one that ran
   * until its server went down, however soon after that happens.
   */
  stopped(target: string, id: string, now = Date.now()): void {
    this.#stopped.set(id, now);
    this.#targets.get(target)?.delete(id);
  }

  /** What ran there by the last report, without what was stopped since; null before the first. */
  known(target: string): RestartContainer[] | null {
    const known = this.#targets.get(target);
    return known ? [...known.values()].map((entry) => entry.item) : null;
  }

  /** Nearzero starts it (again). */
  started(id: string): void {
    this.#stopped.delete(id);
  }

  /** The server starts over: what ran before its restart is noted elsewhere. */
  forget(target: string): void {
    this.#targets.delete(target);
  }
}

export function readContainers(value: unknown): RestartContainer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const raw = item as Partial<RestartContainer> | null;
    if (typeof raw?.id !== "string") return [];
    // Restarts noted before 1.4.12 have no names, and only services' containers.
    const service = typeof raw.service === "string" ? raw.service : null;
    const name = typeof raw.name === "string" ? raw.name : "";
    if (!service && !name) return [];
    return [
      { id: raw.id, service, name, healthy: raw.healthy !== false, swarm: raw.swarm === true },
    ];
  });
}
