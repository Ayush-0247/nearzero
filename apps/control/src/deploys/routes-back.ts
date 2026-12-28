import type { RouteSpec } from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import { removeRoute, upsertRoute } from "../routing/routes.ts";
import type { ServerOps } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import type { DeployLog } from "./log.ts";
import { routePrefix } from "./route-keys.ts";

/**
 * Traffic that was switched half way (spec 63.1). Addresses move to a new version one by one; when
 * one can't be moved, the deploy fails and the version before runs on, so those that moved already
 * go back to it. They would reach a container that is gone otherwise.
 */

/** Where each of a service's addresses on this server goes, by route key. */
export type SavedRoutes = ReadonlyMap<string, RouteSpec>;

export async function savedRoutes(
  db: Db,
  target: string,
  serviceId: string,
): Promise<Map<string, RouteSpec>> {
  const rows = await db
    .selectFrom("router_route")
    .select(["key", "spec"])
    .where("target", "=", target)
    .where("key", "like", `${routePrefix(serviceId)}%`)
    .orderBy("key")
    .execute();
  return new Map(rows.map((row) => [row.key, row.spec as unknown as RouteSpec]));
}

/**
 * Sends the addresses back where they went. One given during the switch goes to `elsewhere` (the
 * version before), or away when there is none. An address that was taken away meanwhile stays away.
 */
export async function putRoutesBack(
  services: ControlServices,
  putBack: ServerOps,
  serviceId: string,
  before: SavedRoutes,
  elsewhere: RouteSpec["upstream"] | null,
  log: Pick<DeployLog, "line">,
): Promise<void> {
  const now = await savedRoutes(services.db, putBack.target, serviceId);
  for (const [key, spec] of now) {
    const upstream = before.get(key)?.upstream ?? elsewhere;
    if (upstream && Bun.deepEquals(upstream, spec.upstream)) continue;
    try {
      // The router is asked directly: a server that dropped off for a moment is waited for first.
      await putBack.ready();
      if (upstream) await upsertRoute(services, putBack.target, { ...spec, upstream });
      else await removeRoute(services, putBack.target, key);
    } catch (error) {
      const reason = ((error as Error).message ?? "").trim().replace(/[.\s]+$/, "");
      log.line(
        `${spec.hostnames.join(", ")} couldn't be sent back to the previous version: ${reason}. Deploy again to put it right.`,
      );
    }
  }
}
