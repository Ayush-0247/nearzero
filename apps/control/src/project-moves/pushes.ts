import type { Db } from "../db/database.ts";
import { requestDeploy } from "../deploys/queue.ts";
import type { Logger } from "../log.ts";
import { reasonOf } from "../service-runtime/server-ops.ts";
import { pushesDeployed, release } from "./store.ts";

/**
 * Lets go of services and deploys what was pushed to them while they were held, as it would have
 * been then (spec 55.5). A push is forgotten only once its deploy is asked for, and this comes
 * before the move ends, so a restart of Nearzero in between loses none: the next try finds it.
 */
export async function letGo(
  db: Db,
  log: Logger,
  moveId: string,
  /** Where the services are now; null when that workspace was deleted. */
  workspaceId: string | null,
  serviceIds: readonly string[],
): Promise<void> {
  const pushes = await release(db, moveId, serviceIds);
  if (!workspaceId) return;
  for (const [serviceId, push] of pushes) {
    await requestDeploy(db, {
      serviceId,
      workspaceId,
      trigger: push.trigger,
      requestedBy: null,
      ...(push.title ? { title: push.title } : {}),
      commit: push.commit,
      tag: push.tag,
    }).catch((error) => {
      log.warn("a push held during a move wasn't deployed", {
        serviceId,
        reason: reasonOf(error),
      });
    });
    await pushesDeployed(db, moveId, [serviceId]);
  }
}
