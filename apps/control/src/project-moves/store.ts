import type { MoveItemState, MovePhase } from "@nearzero/shared";
import { type Selectable, sql } from "kysely";
import type { Db } from "../db/database.ts";
import type { HeldPush, MovePiece, ProjectMoveItemTable, ProjectMoveTable } from "../db/schema.ts";

/** A move's own records (spec 55): reading them, and the few ways its job changes them. */

export type MoveRow = Selectable<ProjectMoveTable>;
export type MoveItemRow = Selectable<ProjectMoveItemTable>;

export const MOVE_JOB = "project.move";

/** How long a move waits and how often it looks; tests make these shorter. */
export const moveTimes = {
  /** For a server that isn't connected, or for work that has to end first. */
  waitMs: 30 * 60_000,
  lookAgainMs: 5_000,
  /** Between looks at a deploy, and between saves of how far a copy is. */
  pollMs: 1_000,
};

export async function loadMove(db: Db, id: string): Promise<MoveRow | null> {
  const row = await db
    .selectFrom("project_move")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  return row ?? null;
}

export async function loadItems(db: Db, moveId: string): Promise<MoveItemRow[]> {
  return db
    .selectFrom("project_move_item")
    .selectAll()
    .where("move_id", "=", moveId)
    .orderBy("position")
    .execute();
}

export async function setPhase(db: Db, id: string, phase: MovePhase): Promise<void> {
  await db
    .updateTable("project_move")
    .set({ phase, waiting_since: null, waiting_for: null })
    .where("id", "=", id)
    .where("state", "=", "running")
    .execute();
}

export async function setItem(
  db: Db,
  item: Pick<MoveItemRow, "move_id" | "position">,
  values: {
    state?: MoveItemState;
    stopped?: string[];
    pieces?: MovePiece[];
    was_running?: boolean;
    total_bytes?: number | null;
    copied_bytes?: number;
    deployment_id?: string | null;
    error?: string | null;
  },
): Promise<void> {
  const { stopped, pieces, ...rest } = values;
  await db
    .updateTable("project_move_item")
    .set({
      ...rest,
      ...(stopped ? { stopped: JSON.stringify(stopped) } : {}),
      ...(pieces ? { pieces: JSON.stringify(pieces) } : {}),
    })
    .where("move_id", "=", item.move_id)
    .where("position", "=", item.position)
    .execute();
}

/** Adds what the person has to know or do, each once. */
export async function addNotes(db: Db, id: string, notes: readonly string[]): Promise<void> {
  if (notes.length === 0) return;
  await db.transaction().execute((trx) => noteIn(trx, id, notes));
}

/** The same, within a transaction that writes more. */
export async function noteIn(trx: Db, id: string, notes: readonly string[]): Promise<void> {
  if (notes.length === 0) return;
  const row = await trx
    .selectFrom("project_move")
    .select("notes")
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirstOrThrow();
  await trx
    .updateTable("project_move")
    .set({ notes: JSON.stringify([...new Set([...row.notes, ...notes])]) })
    .where("id", "=", id)
    .execute();
}

export async function cancelAsked(db: Db, id: string): Promise<boolean> {
  const row = await db
    .selectFrom("project_move")
    .select("cancel_requested_at")
    .where("id", "=", id)
    .executeTakeFirst();
  return row?.cancel_requested_at !== null;
}

/**
 * Lets go of services, so they can be changed again. Answers what was pushed meanwhile, every
 * time it is asked until `pushesDeployed` says that is done.
 */
export async function release(
  db: Db,
  moveId: string,
  serviceIds: readonly string[],
): Promise<Map<string, HeldPush>> {
  if (serviceIds.length === 0) return new Map();
  return db.transaction().execute(async (trx) => {
    await trx
      .updateTable("service")
      .set({ moving_id: null })
      .where("id", "in", [...serviceIds])
      .where("moving_id", "=", moveId)
      .execute();
    const rows = await trx
      .selectFrom("project_move_item")
      .select(["service_id", "pushed"])
      .where("move_id", "=", moveId)
      .where("service_id", "in", [...serviceIds])
      .where("pushed", "is not", null)
      .execute();
    return new Map(rows.flatMap((row) => (row.pushed ? [[row.service_id, row.pushed]] : [])));
  });
}

/** What was pushed to these services has its deploy, so nothing asks for it again. */
export async function pushesDeployed(
  db: Db,
  moveId: string,
  serviceIds: readonly string[],
): Promise<void> {
  await db
    .updateTable("project_move_item")
    .set({ pushed: null })
    .where("move_id", "=", moveId)
    .where("service_id", "in", [...serviceIds])
    .execute();
}

/** Ends a move and lets go of everything it still holds. */
export async function endMove(
  db: Db,
  id: string,
  state: "done" | "failed" | "cancelled",
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const ended = await trx
      .updateTable("project_move")
      .set({
        state,
        phase: "finished",
        waiting_since: null,
        waiting_for: null,
        finished_at: sql<Date>`now()`,
      })
      .where("id", "=", id)
      .where("state", "=", "running")
      .returning("id")
      .executeTakeFirst();
    await trx.updateTable("project").set({ moving_id: null }).where("moving_id", "=", id).execute();
    await trx.updateTable("service").set({ moving_id: null }).where("moving_id", "=", id).execute();
    return ended !== undefined;
  });
}
