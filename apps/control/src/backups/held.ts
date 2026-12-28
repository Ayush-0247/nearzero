import { AppError, BACKUP_MESSAGES } from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import type { BackupOperation } from "./tables.ts";

/**
 * A service a backup or a restore has to itself (spec 63.2): a backup that stops it while it
 * copies, or a restore into it. Nothing else may start, stop or replace its containers meanwhile:
 * a new version would write to a volume that is being emptied and filled, and a service stopped by
 * hand would be started again when the run ends.
 *
 * A restore into a new copy (53.4) holds nothing: it deploys the copy itself, before anyone uses it.
 */
export async function heldByRun(db: Db, serviceId: string): Promise<BackupOperation | null> {
  const run = await db
    .selectFrom("backup_run")
    .select("operation")
    .where("service_id", "=", serviceId)
    .where("status", "=", "running")
    .where("exclusive", "=", true)
    .where("into_copy", "=", false)
    .executeTakeFirst();
  return run?.operation ?? null;
}

/** Refuses to start or stop a service a backup or a restore has to itself. */
export async function refuseWhileHeld(db: Db, serviceId: string): Promise<void> {
  const operation = await heldByRun(db, serviceId);
  if (!operation) return;
  throw new AppError(
    "conflict",
    operation === "restore" ? BACKUP_MESSAGES.heldByRestore : BACKUP_MESSAGES.heldByBackup,
  );
}
