import { AppError, MOVING_REFUSAL, serverMovingMessage } from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import type { HeldPush } from "../db/schema.ts";

/**
 * What a running move to another workspace holds (spec 55.5): its project's services, through
 * `moving_id` on their rows, and the servers it takes from, copies to or brings along.
 */

/** A deploy asked for while the service's project moves. A push is kept for after it. */
export class ProjectMoving extends AppError {
  constructor() {
    super("conflict", MOVING_REFUSAL);
  }
}

/** The servers among these a running move works on. One brought along is free once it moved. */
export async function serversMoving(db: Db, serverIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(serverIds)];
  if (ids.length === 0) return new Set();
  const rows = await db
    .selectFrom("project_move_item as i")
    .innerJoin("project_move as m", "m.id", "i.move_id")
    .innerJoin("job as j", "j.id", "m.job_id")
    .select(["i.from_server_id", "i.to_server_id"])
    .where("m.state", "=", "running")
    .where("j.state", "in", ["queued", "running"])
    .where((eb) => eb.or([eb("i.way", "=", "copy"), eb("m.switched_at", "is", null)]))
    .where((eb) => eb.or([eb("i.from_server_id", "in", ids), eb("i.to_server_id", "in", ids)]))
    .execute();
  const found = new Set<string>();
  for (const row of rows) {
    if (row.from_server_id) found.add(row.from_server_id);
    if (row.to_server_id) found.add(row.to_server_id);
  }
  return new Set(ids.filter((id) => found.has(id)));
}

/** Refuses setup, a restart or a delete of a server a project is being moved from or to. */
export async function refuseWhileServerMoves(
  db: Db,
  server: { id: string; name: string },
): Promise<void> {
  if ((await serversMoving(db, [server.id])).size > 0) {
    throw new AppError("conflict", serverMovingMessage(server.name));
  }
}

/**
 * Refuses to put anything on a server that is coming along with a project: it is about to belong
 * to another workspace. Its row is locked before this (server-setup/removing.ts), as the move
 * locks it to start, so neither misses the other.
 */
export async function refuseOnServerLeaving(db: Db, serverId: string): Promise<void> {
  const leaving = await db
    .selectFrom("project_move_item as i")
    .innerJoin("project_move as m", "m.id", "i.move_id")
    .innerJoin("server as s", "s.id", "i.from_server_id")
    .select("s.name")
    .where("i.from_server_id", "=", serverId)
    .where("i.way", "=", "bring")
    .where("m.state", "=", "running")
    .where("m.switched_at", "is", null)
    .executeTakeFirst();
  if (leaving) throw new AppError("conflict", serverMovingMessage(leaving.name));
}

/**
 * Keeps what a push, a tag or a deploy webhook asked for while the service was held, the newest
 * one only, as the deploy queue does (spec 55.5). Asked under the lock on the service's row, and
 * the move reads it under that lock when it lets go, so none is ever missed.
 */
export async function keepPush(
  db: Db,
  service: { id: string; moving_id: string },
  push: HeldPush,
): Promise<void> {
  await db
    .updateTable("project_move_item")
    .set({ pushed: JSON.stringify(push) })
    .where("move_id", "=", service.moving_id)
    .where("service_id", "=", service.id)
    .execute();
}
