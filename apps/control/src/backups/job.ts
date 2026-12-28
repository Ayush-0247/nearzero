import {
  AppError,
  BACKUP_MESSAGES,
  type BackupFileEntry,
  backupFileName,
  backupPrefix,
  destinationPlace,
  destinationSecrets,
  formatBytes,
  isBackupFileName,
  isDeploymentOpen,
  isLegacyFileOf,
  newestFirst,
  VERSION,
  type VolumeUserContainer,
} from "@nearzero/shared";
import { sql } from "kysely";
import { z } from "zod";
import { requestDeploy } from "../deploys/queue.ts";
import { DeferJob, defineJob } from "../jobs/definition.ts";
import type { Logger } from "../log.ts";
import { HubStopping, RunnerCommandError, targetOf } from "../runners/hub.ts";
import { serverRestarting } from "../server-setup/server-restart-state.ts";
import { Cancelled, NotResumable, reasonOf, ServerOps } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import type { LoadedDestination } from "./destinations.ts";
import { emitBackupEvent } from "./events.ts";
import { checkRestoreKey, fileKindOf } from "./files.ts";
import { oldRunnerMessage } from "./places.ts";
import { testAfterBackup } from "./restore-tests.ts";
import {
  archivesDataFolder,
  databaseParams,
  destinationOf,
  openDatabaseSecrets,
  RunFailure,
  restoreContainer,
  rolesSource,
  runningContainer,
  serviceWithSecrets,
  tooOldReason,
  workKey,
} from "./run-work.ts";
import {
  claimRun,
  finishRun,
  holdRun,
  publishStatus,
  RUN_JOB_KIND,
  RunLog,
  type RunOutcome,
  type RunRow,
} from "./runs.ts";
import type { ScheduleRow } from "./schedules.ts";
import {
  accessOfPerson,
  belongsTo,
  checkSharerRights,
  checkVolume,
  type VolumeCheck,
  workspaceOwner,
} from "./volumes.ts";

/**
 * The background job of every backup and restore run (spec 08 8.3, 17.2, 17.3, 23.1). It runs
 * the work on the service's own server through its runner, writes everything to the run's log,
 * and records the real result: a run whose any step failed, or that uploaded nothing, is Failed.
 * Keep N prunes the schedule's older files only after a successful upload.
 */

export const STOPPED_MESSAGE =
  "The control plane stopped while this run was in progress. Run it again.";

const sizeWords = (bytes: number): string => formatBytes(bytes);

/** Longer than any backup runs, so no upload still going is ever taken for a leftover. */
const LEFTOVER_MS = 48 * 60 * 60_000;

/**
 * What uploads cut off by a server that went down left on an SFTP server: our own file names with
 * ".partial" behind them (spec 59.4), older than any backup still running.
 */
function leftovers(files: BackupFileEntry[], prefix: string): string[] {
  const before = Date.now() - LEFTOVER_MS;
  return files
    .filter((file) => file.key.startsWith(prefix) && Date.parse(file.modifiedAt) < before)
    .map((file) => file.key)
    .filter((key) => {
      const name = key.slice(prefix.length);
      const whole = name.replace(/(\.[A-Za-z0-9]{8})?\.partial$/, "");
      return whole !== name && !name.includes("/") && isBackupFileName(whole);
    });
}

/**
 * Deletes the schedule's older files beyond the newest `keep` (spec 17.2). Only this schedule's
 * own files count (B1-52): those its runs wrote (backup_file), and for a schedule moved from
 * 0.1.x the files 0.1.x wrote in its folder (R3-44), for a volume only its own volume's (C1-12).
 * A file another schedule wrote into the same folder, of another volume or through another
 * destination, is never touched (G3-20).
 */
async function prune(
  services: ControlServices,
  ops: ServerOps,
  destination: LoadedDestination,
  schedule: { id: string; legacy_files: boolean },
  prefix: string,
  kind: ReturnType<typeof fileKindOf>,
  /** A volume's own schedule: only 0.1.x's archives of that volume are its files. */
  volume: string | null,
  keep: number,
  log: RunLog,
): Promise<void> {
  const listing = (await ops.command(
    "backup.files",
    { destination: destination.runner, prefix },
    120_000,
  )) as { files: BackupFileEntry[] };
  const written = new Set(
    (
      await services.db
        .selectFrom("backup_file")
        .select("key")
        .where("schedule_id", "=", schedule.id)
        .execute()
    ).map((row) => row.key),
  );
  const ours = listing.files
    .filter((file) => file.key.startsWith(prefix))
    .map((file) => file.key.slice(prefix.length))
    .filter((name) => !name.includes("/") && isBackupFileName(name, kind))
    .filter(
      (name) =>
        written.has(`${prefix}${name}`) || (schedule.legacy_files && isLegacyFileOf(name, volume)),
    )
    .sort(newestFirst);
  const cutOff = leftovers(listing.files, prefix);
  if (cutOff.length > 0) {
    const what = `${cutOff.length} unfinished ${cutOff.length === 1 ? "upload" : "uploads"} left by an interrupted backup`;
    try {
      await ops.command("backup.prune", { destination: destination.runner, keys: cutOff }, 120_000);
      log.line(`Deleted ${what}.`);
    } catch (error) {
      // Another schedule of the same folder may have just deleted them: this backup is whole.
      if (!(error instanceof RunnerCommandError)) throw error;
      log.line(`Couldn't delete ${what}. The next backup tries again.`);
    }
  }
  const doomed = ours.slice(keep);
  if (doomed.length === 0) {
    log.line(
      `Keeping the last ${keep}: this schedule has ${ours.length} ${ours.length === 1 ? "backup" : "backups"} in ${prefix}, nothing to delete.`,
    );
    return;
  }
  const keys = doomed.map((name) => `${prefix}${name}`);
  await ops.command("backup.prune", { destination: destination.runner, keys }, 120_000);
  await services.db
    .deleteFrom("backup_file")
    .where("schedule_id", "=", schedule.id)
    .where("key", "in", keys)
    .execute();
  // They leave the Backups tab's list, which offers to restore each one it shows (66.9).
  await services.db
    .updateTable("backup_run")
    .set({ file_deleted_at: sql<Date>`now()` })
    .where("schedule_id", "=", schedule.id)
    .where("operation", "=", "backup")
    .where("file_key", "in", keys)
    .execute();
  log.line(
    `Keeping the last ${keep}: deleted ${doomed.length} older ${doomed.length === 1 ? "backup" : "backups"} (${doomed.join(", ")}).`,
  );
}

interface BackupPlan {
  /** Null for a one-time backup (spec 59.5). */
  schedule: ScheduleRow | null;
  folder: string;
  innerService: string | null;
  database: string | null;
  volume: string | null;
  stopService: boolean;
}

/** What to back up and into which folder: its schedule's words, or a one-time backup's own. */
async function planOf(services: ControlServices, run: RunRow): Promise<BackupPlan> {
  if (run.folder !== null) {
    return {
      schedule: null,
      folder: run.folder,
      innerService: run.inner_service,
      database: run.database_name,
      volume: run.volume_name,
      stopService: run.stop_service,
    };
  }
  const schedule = run.schedule_id
    ? await services.db
        .selectFrom("backup_schedule")
        .selectAll()
        .where("id", "=", run.schedule_id)
        .executeTakeFirst()
    : undefined;
  if (!schedule) throw new RunFailure("The schedule was deleted.");
  return {
    schedule,
    folder: schedule.folder,
    innerService: schedule.inner_service,
    database: schedule.database_name,
    // A copy of a Redis's volume asked for just before an upgrade, whose schedule has none now.
    volume: schedule.volume_name ?? run.volume_name,
    stopService: schedule.stop_service,
  };
}

async function backup(
  services: ControlServices,
  run: RunRow,
  log: RunLog,
  ops: ServerOps,
): Promise<RunOutcome> {
  const { schedule, ...plan } = await planOf(services, run);
  const row = await serviceWithSecrets(services, run);
  const destination = await destinationOf(services, run);
  log.hide(destinationSecrets(destination.runner));
  const prefix = backupPrefix(row.app_name, plan.folder, plan.innerService);
  const kind = run.kind === "volume" ? "volume" : fileKindOf(row);
  const archive = run.kind === "database" && archivesDataFolder(row);
  const key = `${prefix}${backupFileName(
    new Date(run.started_at ?? Date.now()),
    kind,
    archive,
    run.kind === "volume" ? plan.volume : null,
  )}`;
  log.line(
    `Destination: ${destination.name} (${destinationPlace(destination.runner.provider, destination.bucket)}), file ${key}`,
  );
  let result: { key: string; bytes: number };
  if (run.kind === "database") {
    const container = await runningContainer(ops, row.id);
    const params = databaseParams(row, openDatabaseSecrets(services, row), plan.database);
    log.hide([params.password, params.rootPassword]);
    log.line(
      archive
        ? `Archiving the data folder of ${row.name}, with every namespace.`
        : params.database
          ? `Dumping the database ${params.database} of ${row.name}.`
          : `Dumping ${row.name}.`,
    );
    result = (await ops.stream(
      "backup.database",
      { runId: run.id, ...params, container, destination: destination.runner, key, archive },
      (text) => log.output(text),
      12 * 3_600_000,
      { key: workKey(run.id) },
    )) as { key: string; bytes: number };
  } else {
    const volume = plan.volume as string;
    const check = await checkVolume(services, row, volume);
    // Reading a volume another service also uses would hand its data to this one (B1-03).
    if (check.others.length > 0) throw new RunFailure(BACKUP_MESSAGES.sharedVolumeBackup);
    // Shared with other apps of the workspace (32.15): the person it runs for, who asked for it
    // or else the schedule's person (32.23a), must still be able to back up every one of them.
    await requireRunRights(services, run, check, schedule);
    const running = (container: VolumeUserContainer) =>
      container.state === "running" &&
      (belongsTo(container, row) || check.sharerContainers.includes(container));
    // A consistent copy of a shared volume stops every app writing to it, not only this one.
    const stop = plan.stopService
      ? check.users.filter(running).map((container) => container.id)
      : [];
    if (plan.stopService) {
      // The log outlives the sharing: a reader may later see this run without being given the
      // other apps, so their containers are never counted (32.23a).
      const others = check.sharerContainers.filter(running).length;
      log.line(
        stop.length > 0
          ? `Stopping ${count(stop.length - others, "container")} of ${row.name}${others > 0 ? ", and those of the other apps sharing the volume," : ""} while copying.`
          : `None of the containers using ${volume} is running, so nothing is stopped.`,
      );
    }
    log.line(`Archiving the volume ${volume}.`);
    result = (await ops.stream(
      "backup.volume",
      { runId: run.id, volume, stop, destination: destination.runner, key },
      (text) => log.output(text),
      12 * 3_600_000,
      { key: workKey(run.id) },
    )) as { key: string; bytes: number };
  }
  // Never "Succeeded" having uploaded nothing (spec 23.1).
  if (!result || typeof result.bytes !== "number" || result.bytes <= 0) {
    throw new RunFailure(BACKUP_MESSAGES.uploadedNothing);
  }
  log.line(`Uploaded ${result.key} (${sizeWords(result.bytes)}).`);
  // A one-time backup is no schedule's to prune: its file stays (spec 59.5).
  if (!schedule) return { status: "succeeded", fileKey: result.key, sizeBytes: result.bytes };
  // The file is this schedule's: its Keep N counts it, no other schedule's does (B1-52).
  await services.db
    .insertInto("backup_file")
    .values({
      schedule_id: schedule.id,
      key: result.key,
      database_name: run.kind === "database" ? (plan.database ?? "") : null,
    })
    .onConflict((conflict) => conflict.columns(["schedule_id", "key"]).doNothing())
    .execute();
  if (schedule.keep !== null) {
    try {
      const volume = run.kind === "volume" ? plan.volume : null;
      await prune(services, ops, destination, schedule, prefix, kind, volume, schedule.keep, log);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      return {
        status: "failed",
        error: `The backup was uploaded, but deleting older backups failed: ${reasonOf(error)}`,
        fileKey: result.key,
        sizeBytes: result.bytes,
      };
    }
  }
  return { status: "succeeded", fileKey: result.key, sizeBytes: result.bytes };
}

/** The new database's last deploy: what a restore into it waits for (spec 53.4). */
async function lastDeploy(services: ControlServices, serviceId: string) {
  return services.db
    .selectFrom("deployment")
    .select(["status", "error"])
    .where("service_id", "=", serviceId)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
}

const deployNew = (services: ControlServices, run: RunRow, serviceId: string) =>
  requestDeploy(services.db, {
    workspaceId: run.workspace_id,
    serviceId,
    trigger: "manual",
    requestedBy: run.requested_by,
    title: "New database for a backup",
  });

/**
 * Whether a restore into a new database still waits for it to start. Its first look asks for the
 * deploy; a deploy that ended, however it ended, lets the restore go on and say so.
 */
async function newDatabaseStarting(services: ControlServices, run: RunRow): Promise<boolean> {
  if (!run.into_copy || !run.service_id) return false;
  const last = await lastDeploy(services, run.service_id);
  if (last) return isDeploymentOpen(last.status);
  try {
    await deployNew(services, run, run.service_id);
  } catch {
    // Its server is being deleted, say: the restore itself asks again and records why.
    return false;
  }
  const log = await RunLog.open(services.db, run);
  log.line(`Added the database ${run.service_name}. The backup is loaded once it has started.`);
  await log.flush();
  return true;
}

/** Loads a backup of one database into the new one made for it (spec 53.4). */
async function restoreIntoNew(
  services: ControlServices,
  run: RunRow,
  log: RunLog,
  ops: ServerOps,
): Promise<RunOutcome> {
  const row = await serviceWithSecrets(services, run);
  const key = run.file_key as string;
  if (!run.source_service_id) {
    throw new RunFailure(
      "The database this backup belongs to was deleted, so the backup wasn't loaded.",
    );
  }
  const source = await serviceWithSecrets(services, run, run.source_service_id);
  // The file is checked against the database it was picked from again before anything runs (G2).
  checkRestoreKey(source, key);
  const deploy = await lastDeploy(services, row.id);
  if (!deploy) await deployNew(services, run, row.id);
  if (!deploy || deploy.status === "failed" || deploy.status === "cancelled") {
    throw new RunFailure(
      `${row.name} didn't start, so the backup wasn't loaded. ${
        deploy?.error ?? "See its Deployments."
      }`,
    );
  }
  const destination = await destinationOf(services, run);
  log.hide(destinationSecrets(destination.runner));
  const container = await runningContainer(ops, row.id);
  const live = openDatabaseSecrets(services, source);
  const params = databaseParams(row, openDatabaseSecrets(services, row), run.database_name, true);
  log.hide([params.password, params.rootPassword, live.password, live.rootPassword]);
  log.line(`Restoring ${key} from ${destination.name} into the new database ${row.name}.`);
  const running = (await ops.serviceContainers(source.id)).find((item) => item.state === "running");
  try {
    const result = (await ops.stream(
      "restore.new-database",
      {
        runId: run.id,
        ...params,
        sourceDatabase: run.source_database,
        container,
        destination: destination.runner,
        key,
        rolesFrom: rolesSource(source, live, running?.id),
      },
      (text) => log.output(text),
      12 * 3_600_000,
      { key: workKey(run.id) },
    )) as { bytes: number };
    log.line(`Restored ${key} (${sizeWords(result?.bytes ?? 0)}).`);
    return { status: "succeeded", fileKey: key, sizeBytes: result?.bytes ?? null };
  } catch (error) {
    if (error instanceof RunnerCommandError && error.runnerCode === "unsupported") {
      throw new RunFailure(oldRunnerMessage("restoring into a new database"));
    }
    throw error;
  }
}

async function restore(
  services: ControlServices,
  run: RunRow,
  log: RunLog,
  ops: ServerOps,
): Promise<RunOutcome> {
  if (run.into_copy) return restoreIntoNew(services, run, log, ops);
  const row = await serviceWithSecrets(services, run);
  const key = run.file_key as string;
  // The file is checked against the service's prefixes again before anything runs (G2).
  checkRestoreKey(row, key);
  const destination = await destinationOf(services, run);
  log.hide(destinationSecrets(destination.runner));
  let result: { bytes: number };
  if (run.kind === "database") {
    const container = await restoreContainer(ops, row);
    const params = databaseParams(row, openDatabaseSecrets(services, row), run.database_name, true);
    log.hide([params.password, params.rootPassword]);
    log.line(
      `Restoring ${key} from ${destination.name} into ${
        params.database
          ? `the database ${params.database} of ${row.name}`
          : row.kind === "mongodb"
            ? `every database it holds, in ${row.name}`
            : row.name
      }.`,
    );
    result = (await ops.stream(
      "restore.database",
      {
        runId: run.id,
        ...params,
        sourceDatabase: run.source_database,
        container,
        destination: destination.runner,
        key,
      },
      (text) => log.output(text),
      12 * 3_600_000,
      { key: workKey(run.id) },
    )) as { bytes: number };
  } else {
    const volume = run.volume_name as string;
    log.line(`Restoring ${key} from ${destination.name} into the volume ${volume} of ${row.name}.`);
    const check = await checkVolume(services, row, volume, { allowMissing: true });
    if (check.others.length > 0) throw new RunFailure(BACKUP_MESSAGES.sharedVolume);
    await requireRunRights(services, run, check, null);
    // Never how many: a later reader may not be given the other apps (32.23a).
    if (check.sharerContainers.length > 0) {
      log.line(
        "The other apps sharing the volume are stopped while it is restored, and started again afterwards.",
      );
    }
    if (check.missing) {
      log.line(`The volume ${volume} isn't on the server yet, so the restore makes it.`);
    }
    result = (await ops.stream(
      "restore.volume",
      {
        runId: run.id,
        volume,
        allowedContainers: check.users.map((container) => container.id),
        destination: destination.runner,
        key,
        create: check.missing ? { labels: check.createLabels } : null,
      },
      (text) => log.output(text),
      12 * 3_600_000,
      { key: workKey(run.id) },
    )) as { bytes: number };
  }
  log.line(`Restored ${key} (${sizeWords(result?.bytes ?? 0)}).`);
  return { status: "succeeded", fileKey: key, sizeBytes: result?.bytes ?? null };
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * For a volume other apps share (spec 32.15): the run's person must still be allowed to back up
 * (or restore) every app that uses it. Rights can change between the request and the run, and a
 * scheduled run has no one asking. The person is who asked for the run; else the schedule's
 * person (32.23a: whoever last edited it, else who added it), or the workspace's owner when it
 * has no known person. A schedule whose person has left fails until someone edits it.
 */
async function requireRunRights(
  services: ControlServices,
  run: RunRow,
  check: VolumeCheck,
  schedule: Pick<ScheduleRow, "runs_for"> | null,
): Promise<void> {
  if (check.sharers.length === 0) return;
  const restore = run.operation === "restore";
  const refusal = restore
    ? BACKUP_MESSAGES.sharedVolumeRestoreRunRights
    : BACKUP_MESSAGES.sharedVolumeRunRights;
  const personId =
    run.requested_by ??
    (schedule
      ? (schedule.runs_for ?? (await workspaceOwner(services.db, run.workspace_id)))
      : null);
  const access = await accessOfPerson(services, run.workspace_id, personId);
  if (!access) {
    if (!run.requested_by && schedule?.runs_for) {
      throw new RunFailure(BACKUP_MESSAGES.schedulePersonLeft);
    }
    throw new RunFailure(refusal);
  }
  try {
    checkSharerRights(access, check.sharers, restore ? "service.restore" : "service.backups");
  } catch {
    throw new RunFailure(refusal);
  }
}

/** Carries out one claimed run and records how it ended. */
export async function executeRun(
  services: ControlServices,
  run: RunRow,
  signal: AbortSignal,
  log: Logger,
  resume = false,
): Promise<RunRow | null> {
  const runLog = await RunLog.open(services.db, run);
  const what = run.operation === "restore" ? "restore" : "backup";
  runLog.line(
    resume
      ? `Nearzero restarted while this ${what} ran; following it again (Nearzero ${VERSION}).`
      : `Initializing ${what} (Nearzero ${VERSION})`,
  );
  await publishStatus(services.db, run.id);
  // Resuming, the work already going on its server is followed and never started again.
  const ops = new ServerOps(services, targetOf(run.server_id), signal, { resume });
  let outcome: RunOutcome;
  try {
    await ops.runnerReady();
    outcome =
      run.operation === "restore"
        ? await restore(services, run, runLog, ops)
        : await backup(services, run, runLog, ops);
  } catch (error) {
    if (error instanceof HubStopping) {
      // The work goes on on its server; the job's next attempt follows it again (B2-20).
      runLog.line(
        `Nearzero is restarting; the ${what} goes on and is followed again once it's back.`,
      );
      await runLog.flush();
      throw error;
    }
    const reason =
      error instanceof Cancelled
        ? "The run was stopped because the control plane is shutting down."
        : error instanceof NotResumable
          ? STOPPED_MESSAGE
          : ((await tooOldReason(services, run, error)) ?? reasonOf(error));
    outcome = { status: "failed", error: reason };
    if (!(error instanceof RunFailure) && !(error instanceof AppError)) {
      log.warn("backup run failed", { runId: run.id, error });
    }
  }
  if (outcome.status === "failed") {
    runLog.line(`${what === "restore" ? "Restore failed" : "Backup failed"}: ${outcome.error}`);
  } else {
    runLog.line(what === "restore" ? "Restore finished." : "Backup finished.");
  }
  await runLog.flush();
  const finished = await finishRun(services.db, run.id, outcome);
  if (finished) {
    await emitBackupEvent(services.db, log, finished);
    await publishStatus(services.db, run.id);
    await testAfterBackup(services, log, finished);
  }
  return finished;
}

export function runBackupJob(services: ControlServices) {
  return defineJob({
    kind: RUN_JOB_KIND,
    payload: z.object({ runId: z.string().uuid() }),
    maxAttempts: 2,
    // Backups and restores have lanes of their own: no task run or setup holds one (R4-03).
    lane: "backup",
    async run({ runId }, { job, signal, log }) {
      const current = await services.db
        .selectFrom("backup_run")
        .selectAll()
        .where("id", "=", runId)
        .executeTakeFirst();
      if (!current) return;
      if (current.status === "running") {
        // A run already under way when the control plane stopped is not started twice: it is
        // followed again on its server, or failed when the server no longer has it (B2-20).
        // Another job for a run that is running leaves it alone.
        if (current.job_id === job.id && job.attempt > 1) {
          await executeRun(services, current, signal, log, true);
        }
        return;
      }
      if (current.status !== "queued") return;
      // One that hasn't started waits while Nearzero restarts its server (spec 46.7).
      if (await serverRestarting(services.db, targetOf(current.server_id), log)) {
        await holdRun(services.db, runId, job.id);
        throw new DeferJob(10_000, "the server is restarting");
      }
      if (await newDatabaseStarting(services, current)) {
        await holdRun(services.db, runId, job.id);
        throw new DeferJob(3_000, "the new database is starting");
      }
      const claimed = await claimRun(services.db, runId);
      // Cancelled or finished meanwhile, or waiting for a run of its schedule to end (that run
      // hands over to it when it does).
      if (claimed === null || claimed === "wait") return;
      await services.db
        .updateTable("backup_run")
        .set({ job_id: job.id })
        .where("id", "=", runId)
        .execute();
      await executeRun(services, claimed, signal, log);
    },
  });
}
