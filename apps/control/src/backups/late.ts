import { nextRunAfter, parseCron } from "@nearzero/shared";
import type { Db } from "../db/database.ts";
import { schedulesStartedAt } from "../jobs/started.ts";
import type { Logger } from "../log.ts";
import { emitLateBackup } from "./events.ts";
import { loadScheduleContext, movedNextRun, serverTimeZone } from "./schedules.ts";

/**
 * Late backups (spec 53.1): a schedule whose run was due more than an hour ago, with none
 * finished since. It covers what a failed run's own message can't: a run that never started,
 * because Nearzero was stopped when it was due or because it is still waiting. A run that failed
 * isn't late, and nothing is while a backup or restore of the service is running, or in the moment
 * between one's end and the start of the one that waited for it.
 */

export const LATE_AFTER_MS = 60 * 60_000;
/** How long a waiting run may take to start once the one it waited for has ended. */
const HANDOVER_MS = 60_000;

/**
 * When the run a schedule is waiting for was due, or null when it isn't late. `countsFrom` is the
 * end of its last finished run, or when it was added, switched on or given another time (by hand,
 * or by its server's time zone changing).
 */
export function lateSince(cron: string, countsFrom: Date, zone: string, now: Date): Date | null {
  // A run due after `countsFrom` can't be an hour late yet.
  if (countsFrom.getTime() + LATE_AFTER_MS >= now.getTime()) return null;
  const parsed = parseCron(cron);
  if (!parsed.ok) return null;
  const due = nextRunAfter(parsed.cron, countsFrom.getTime(), zone);
  return due !== null && due + LATE_AFTER_MS <= now.getTime() ? new Date(due) : null;
}

export interface LateBackup {
  scheduleId: string;
  dueAt: Date;
  /** The server's time zone, which the schedule's times are in. */
  zone: string;
  /** The due time people were last told about. */
  told: Date | null;
}

/** The late schedules, of one service or of all of them. */
export async function lateBackups(
  db: Db,
  options: { serviceId?: string; now?: Date } = {},
): Promise<LateBackup[]> {
  const now = options.now ?? new Date();
  let query = db
    .selectFrom("backup_schedule as s")
    .innerJoin("service as v", "v.id", "s.service_id")
    .select(["s.id", "s.cron", "s.next_run_at", "s.expected_from", "s.late_told", "v.server_id"])
    .select((eb) =>
      eb
        .selectFrom("backup_run as r")
        .select((inner) => inner.fn.max("r.finished_at").as("at"))
        .whereRef("r.schedule_id", "=", "s.id")
        .where("r.operation", "=", "backup")
        .where("r.status", "in", ["succeeded", "failed"])
        .as("last_finished"),
    )
    .where("s.enabled", "=", true)
    .where("v.deleting_run_id", "is", null)
    // Held while its project moves to another workspace (spec 55.5).
    .where("v.moving_id", "is", null)
    .where("s.expected_from", "<", new Date(now.getTime() - LATE_AFTER_MS))
    .where(({ eb, and, exists, not, or }) => {
      const runs = eb
        .selectFrom("backup_run as busy")
        .select("busy.id")
        .whereRef("busy.service_id", "=", "s.service_id")
        .where("busy.operation", "!=", "test");
      return not(
        or([
          exists(runs.where("busy.status", "=", "running")),
          and([
            exists(runs.where("busy.status", "=", "queued")),
            exists(runs.where("busy.finished_at", ">", new Date(now.getTime() - HANDOVER_MS))),
          ]),
        ]),
      );
    });
  if (options.serviceId) query = query.where("s.service_id", "=", options.serviceId);
  const zones = new Map<string | null, string>();
  const late: LateBackup[] = [];
  for (const row of await query.execute()) {
    let zone = zones.get(row.server_id);
    if (zone === undefined) {
      zone = await serverTimeZone(db, row.server_id);
      zones.set(row.server_id, zone);
    }
    // The next tick moves its next time to the new zone and counts from then.
    if (movedNextRun(row, zone, now)) continue;
    const finished = row.last_finished ? new Date(row.last_finished as Date).getTime() : 0;
    const from = new Date(Math.max(new Date(row.expected_from).getTime(), finished));
    const dueAt = lateSince(row.cron, from, zone, now);
    if (!dueAt) continue;
    late.push({
      scheduleId: row.id,
      dueAt,
      zone,
      told: row.late_told ? new Date(row.late_told) : null,
    });
  }
  return late;
}

/** Tells people about each late backup, once. Returns how many it told them about. */
export async function tellLateBackups(db: Db, log: Logger, now = new Date()): Promise<number> {
  const startedAt = schedulesStartedAt(db);
  let told = 0;
  for (const late of await lateBackups(db, { now })) {
    if (late.told?.getTime() === late.dueAt.getTime()) continue;
    const context = await loadScheduleContext(db, late.scheduleId);
    if (!context) continue;
    await db.transaction().execute(async (trx) => {
      const marked = await trx
        .updateTable("backup_schedule")
        .set({ late_told: late.dueAt })
        .where("id", "=", late.scheduleId)
        .where((eb) => eb.or([eb("late_told", "is", null), eb("late_told", "!=", late.dueAt)]))
        .executeTakeFirst();
      if (Number(marked.numUpdatedRows) === 0) return;
      await emitLateBackup(trx, {
        ...context,
        dueAt: late.dueAt,
        zone: late.zone,
        whileStopped: startedAt !== null && late.dueAt.getTime() < startedAt.getTime(),
      });
      told++;
    });
  }
  if (told > 0) log.info("late backups", { told });
  return told;
}
