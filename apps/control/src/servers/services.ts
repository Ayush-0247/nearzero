import type { ServiceKind, ServiceLive, ServiceStatus } from "@nearzero/shared";
import type { WorkspaceActor } from "../http/actor.ts";
import { serviceTarget } from "../projects/objects.ts";
import { liveOf } from "../services/live.ts";
import { SERVICE_COLUMNS } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { resolveTarget } from "./targets.ts";

/** A service as its server's window lists it (spec 62.9). */
export interface ServerServiceView {
  id: string;
  name: string;
  kind: ServiceKind;
  project: { id: string; name: string };
  environment: { id: string; name: string };
  status: ServiceStatus;
  live: ServiceLive | null;
  /** A database anyone with its password reaches from anywhere, for the Security tab (65.2). */
  publicPort: number | null;
  /** Whether the person may change it: "Make private" is theirs. */
  canConfigure: boolean;
}

/**
 * The services that run on a server, or on the Nearzero host: the workspace's own, and only those
 * the person was given, as the number on the server's card counts them.
 */
export async function serverServices(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<ServerServiceView[]> {
  const target = await resolveTarget(services, actor, id, "server.see");
  let query = services.db
    .selectFrom("service as s")
    .innerJoin("project as p", "p.id", "s.project_id")
    .innerJoin("environment as e", "e.id", "s.environment_id")
    .select([...SERVICE_COLUMNS, "p.name as project_name", "e.name as environment_name"])
    .where("s.workspace_id", "=", actor.workspace.id)
    .where("s.preview_of", "is", null);
  query =
    target.serverId === null
      ? query.where("s.server_id", "is", null)
      : query.where("s.server_id", "=", target.serverId);
  const rows = await query.orderBy("p.name").orderBy("e.name").orderBy("s.name").execute();
  const visible = rows.filter((row) => actor.access.can("service.see", serviceTarget(row)));
  const live = await liveOf(services, visible);
  return visible.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    project: { id: row.project_id, name: row.project_name },
    environment: { id: row.environment_id, name: row.environment_name },
    status: row.status,
    live: live.get(row.id) ?? null,
    publicPort: row.public_port,
    canConfigure: actor.access.can("service.configure", serviceTarget(row)),
  }));
}
