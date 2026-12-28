import { isDatabaseKind, SERVICE_KIND_LABELS, zonedTimeText } from "@nearzero/shared";
import type { Transaction } from "kysely";
import type { Db } from "../db/database.ts";
import type { Database } from "../db/schema.ts";
import { storableJson } from "../db/storable.ts";
import type { Logger } from "../log.ts";
import type { RunRow } from "./runs.ts";
import { ownDatabase, type ScheduleRow, type ServiceContext } from "./schedules.ts";

/**
 * The "Database backup" and "Volume backup" notification events (spec 15.3): one per finished
 * backup run, success or failure, written to the notification outbox for the notifications
 * milestone to send. A retried job never writes a second one (the run id is the dedupe key). The
 * same two events also say that a backup is late, and that a restore test failed (spec 53).
 * Payloads carry names and results only, never secrets: the project, environment and service, the
 * database and its type or the volume, the destination, the result and the size or the reason.
 */

export const BACKUP_EVENTS = {
  database: "backup.database",
  volume: "backup.volume",
} as const;

export interface BackupEventPayload {
  /** The run, or null for a late backup: no run of it finished. */
  runId: string | null;
  scheduleId: string | null;
  trigger: "schedule" | "manual";
  service: { id: string | null; name: string; kind: string };
  project: string;
  environment: string;
  destination: string;
  volume: string | null;
  /** Database backups: the database dumped (null: every database, MongoDB) and its type (R3-47). */
  database: string | null;
  databaseType: string | null;
  /** "late": it was due over an hour ago; "test-failed": a restore test of it failed. */
  result: "succeeded" | "failed" | "late" | "test-failed";
  /** The reason a run failed, or what is late, in plain words (never secrets). */
  error: string | null;
  file: string | null;
  sizeBytes: number | null;
  /** Late backups: when the run was due. */
  dueAt: string | null;
  finishedAt: string | null;
}

/** The database's type in words, for a database backup. */
function databaseTypeOf(kind: "database" | "volume", serviceKind: string): string | null {
  return kind === "database" && isDatabaseKind(serviceKind)
    ? SERVICE_KIND_LABELS[serviceKind]
    : null;
}

export async function emitBackupEvent(db: Db, log: Logger, run: RunRow): Promise<void> {
  if (run.operation === "restore") return;
  if (run.status !== "succeeded" && run.status !== "failed") return;
  // A restore test only speaks up when it failed (spec 53.2).
  if (run.operation === "test" && run.status !== "failed") return;
  const payload: BackupEventPayload = {
    runId: run.id,
    scheduleId: run.schedule_id,
    trigger: run.trigger,
    service: { id: run.service_id, name: run.service_name, kind: run.service_kind },
    project: run.project_name,
    environment: run.environment_name,
    destination: run.destination_name,
    volume: run.volume_name,
    database: run.kind === "database" ? run.database_name : null,
    databaseType: databaseTypeOf(run.kind, run.service_kind),
    result: run.operation === "test" ? "test-failed" : run.status,
    error: run.error,
    file: run.file_key,
    sizeBytes: run.size_bytes,
    dueAt: null,
    finishedAt: new Date(run.finished_at ?? Date.now()).toISOString(),
  };
  try {
    await db
      .insertInto("notification_outbox")
      .values({
        workspace_id: run.workspace_id,
        event: BACKUP_EVENTS[run.kind],
        dedupe_key: `backup-run:${run.id}`,
        payload: storableJson(payload),
      })
      .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
      .execute();
  } catch (error) {
    // A lost notification never turns a finished backup into a failure.
    log.warn("couldn't record the backup notification", { runId: run.id, error });
  }
}

/** A backup that is over an hour late (spec 53.1). The caller tells people once per due time. */
export async function emitLateBackup(
  db: Transaction<Database>,
  late: {
    schedule: ScheduleRow;
    service: ServiceContext;
    dueAt: Date;
    zone: string;
    /** Nearzero was stopped when it was due, so it never started. */
    whileStopped: boolean;
  },
): Promise<void> {
  const { schedule, service, dueAt } = late;
  const destination = await db
    .selectFrom("backup_destination")
    .select("name")
    .where("id", "=", schedule.destination_id)
    .executeTakeFirstOrThrow();
  const due = zonedTimeText(dueAt.getTime(), late.zone);
  const payload: BackupEventPayload = {
    runId: null,
    scheduleId: schedule.id,
    trigger: "schedule",
    service: { id: service.row.id, name: service.row.name, kind: service.row.kind },
    project: service.projectName,
    environment: service.environmentName,
    destination: destination.name,
    volume: schedule.volume_name,
    database:
      schedule.kind === "database" ? (schedule.database_name ?? ownDatabase(service.row)) : null,
    databaseType: databaseTypeOf(schedule.kind, service.row.kind),
    result: "late",
    error: late.whileStopped
      ? `The backup due ${due} didn't run, because Nearzero was stopped then. Run it now from the service's Backups tab.`
      : `The backup due ${due} hasn't finished yet. Look at the service's Backups tab.`,
    file: null,
    sizeBytes: null,
    dueAt: dueAt.toISOString(),
    finishedAt: null,
  };
  await db
    .insertInto("notification_outbox")
    .values({
      workspace_id: schedule.workspace_id,
      event: BACKUP_EVENTS[schedule.kind],
      dedupe_key: `backup-late:${schedule.id}:${dueAt.toISOString()}`,
      payload: storableJson(payload),
    })
    .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
    .execute();
}
