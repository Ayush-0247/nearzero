import { isBackupHelper, type ServiceKind } from "@nearzero/shared";
import type { ContainerSummary, ServerOps } from "../service-runtime/server-ops.ts";

const RUNNING_STATES = new Set(["running", "restarting", "paused"]);

/**
 * What runs of a service on its server right now, whatever Nearzero last noted about it: a
 * stack's containers can be started one by one, a start may still be on its way, and Docker
 * starts some again by itself after a restart (spec 55.3).
 */
export async function runningContainers(
  ops: ServerOps,
  service: { id: string; kind: ServiceKind; appName: string },
): Promise<ContainerSummary[]> {
  const found = await ops.serviceContainers(service.id);
  if (service.kind === "compose") {
    const known = new Set(found.map((container) => container.id));
    const ofProject = (await ops.command("container.list", {
      all: true,
      labels: [`com.docker.compose.project=${service.appName}`],
    })) as ContainerSummary[];
    for (const container of ofProject) {
      if (!known.has(container.id) && !isBackupHelper(container.labels)) found.push(container);
    }
  }
  return found.filter((container) => RUNNING_STATES.has(container.state));
}
