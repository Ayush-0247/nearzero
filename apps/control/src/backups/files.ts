import {
  AppError,
  BACKUP_MESSAGES,
  type BackupFileEntry,
  type BackupFileKind,
  backupPrefix,
  confirmServiceNameMessage,
  fileBelongsToService,
  isBackupFileName,
  newestFirst,
  type RestoreRequest,
} from "@nearzero/shared";
import { sql } from "kysely";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { isOurId } from "../projects/objects.ts";
import { targetOf } from "../runners/hub.ts";
import type { ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { destinationTarget, loadDestination } from "./destinations.ts";
import { requireNewDatabaseRights, restoreIntoNew, type StartedRestore } from "./new-database.ts";
import { runnerTooOld } from "./places.ts";
import { RunReaders } from "./readers.ts";
import { type NewRun, requestRestoreRun } from "./runs.ts";
import {
  backupKindOf,
  checkDatabaseChoice,
  namesDatabases,
  ownDatabase,
  serviceFor,
} from "./schedules.ts";
import {
  checkSharerRights,
  checkVolume,
  discoverVolumes,
  hiddenVolumes,
  isFileOfVolumes,
} from "./volumes.ts";

/**
 * Finding and restoring backups (spec 08 8.3, 17.3, 24 G1 and G2). A person lists only the files
 * under this service's own prefixes, on the service's own server, and a restore accepts only a
 * file of this service's backups: the key is checked against the service's prefix before
 * anything runs. The files 0.1.x wrote are listed and restored with 1.0's (R2-06, R3-44), and a
 * database backup goes back into the database it was dumped from unless the person names
 * another (R3-45).
 */

export interface BackupFileView {
  key: string;
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  /** Database backups: the database it was dumped from (null: all of it, as for libSQL and Redis). */
  database: string | null;
}

export function fileKindOf(row: Pick<ServiceRow, "kind">): BackupFileKind {
  if (backupKindOf(row.kind) === "volume") return "volume";
  return row.kind as BackupFileKind;
}

/** The prefix a listing or a restore uses: the service's app name, any inner service, folder. */
async function prefixFor(
  services: ControlServices,
  row: ServiceRow,
  folder: string,
  volume: string | undefined,
): Promise<string> {
  if (row.kind !== "compose" || !volume) return backupPrefix(row.app_name, folder);
  // A Compose volume's backups go under <app name>_<inner service> when one service uses it,
  // as its schedules write them.
  const found = (await discoverVolumes(services, row)).volumes.find((item) => item.name === volume);
  const inner = found?.innerServices.length === 1 ? (found.innerServices[0] ?? null) : null;
  return backupPrefix(row.app_name, folder, inner);
}

/**
 * Where this service's backups may be looked for and restored from (32.13): a destination the
 * person was given, or one this service's own backups already use, which keeps working (never
 * named to them) when they weren't given it. Any other is "not found".
 */
async function requireDestinationFor(
  services: ControlServices,
  actor: WorkspaceActor,
  row: ServiceRow,
  destinationId: string,
): Promise<void> {
  if (!isOurId(destinationId)) return;
  if (actor.access.sees(destinationTarget(destinationId))) return;
  const [schedule, run] = await Promise.all([
    services.db
      .selectFrom("backup_schedule")
      .select("id")
      .where("service_id", "=", row.id)
      .where("destination_id", "=", destinationId)
      .executeTakeFirst(),
    services.db
      .selectFrom("backup_run")
      .select("id")
      .where("service_id", "=", row.id)
      .where("destination_id", "=", destinationId)
      .limit(1)
      .executeTakeFirst(),
  ]);
  if (!schedule && !run) {
    throw new AppError(
      "not_found",
      "This destination doesn't exist in this workspace, or you don't have access to it.",
    );
  }
}

export async function listServiceFiles(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
  query: { destinationId: string; folder: string; volume?: string | undefined },
): Promise<{ prefix: string; files: BackupFileView[] }> {
  const { row } = await serviceFor(services, actor, serviceId, "service.restore");
  await actor.access.require("destinations.use");
  await requireDestinationFor(services, actor, row, query.destinationId);
  const destination = await loadDestination(services, actor.workspace.id, query.destinationId);
  // Backups of a volume shared with an app the person wasn't given aren't listed (32.23a).
  const hidden = await hiddenVolumes(services.db, row, actor.access);
  const volume = query.volume && hidden.has(query.volume) ? undefined : query.volume;
  const prefix = await prefixFor(services, row, query.folder, volume);
  const kind = fileKindOf(row);
  const answer = (await services.runners
    .command(
      targetOf(row.server_id),
      "backup.files",
      { destination: destination.runner, prefix },
      { timeoutMs: 120_000 },
    )
    .catch((error: unknown) => {
      const tooOld = runnerTooOld(destination.runner.provider, error);
      throw tooOld ? new AppError("conflict", tooOld) : error;
    })) as { files: BackupFileEntry[] };
  const files = answer.files
    // Only this prefix's own files (never a deeper folder's), and only Nearzero's (G1).
    .filter((file) => file.key.startsWith(prefix) && !file.key.slice(prefix.length).includes("/"))
    .filter((file) => fileBelongsToService(file.key, row.app_name))
    .filter((file) => isBackupFileName(file.key.slice(prefix.length), kind))
    .filter((file) => !isFileOfVolumes(file.key.slice(prefix.length), hidden))
    .map((file) => ({
      key: file.key,
      name: file.key.slice(prefix.length),
      sizeBytes: file.size,
      modifiedAt: file.modifiedAt,
      database: null as string | null,
    }))
    .sort((a, b) => newestFirst(a.name, b.name));
  if (namesDatabases(row.kind)) {
    // What each file restores into by default (R3-45), so the confirm step can name it.
    const sources = await sourceDatabases(
      services.db,
      row,
      files.map((file) => file.key),
      destination.id,
    );
    for (const file of files) file.database = sources.get(file.key) ?? null;
  }
  return { prefix, files };
}

/**
 * Whether a key is a backup of this service (G2). Refused with "This backup belongs to another
 * service." otherwise, before anything runs.
 */
export function checkRestoreKey(row: Pick<ServiceRow, "kind" | "app_name">, key: string): void {
  if (!fileBelongsToService(key, row.app_name)) {
    throw new AppError("forbidden", BACKUP_MESSAGES.otherService, {
      fields: { key: BACKUP_MESSAGES.otherService },
    });
  }
  const name = key.split("/").at(-1) ?? "";
  if (!isBackupFileName(name, fileKindOf(row))) {
    throw new AppError("invalid_request", BACKUP_MESSAGES.wrongFileKind, {
      fields: { key: BACKUP_MESSAGES.wrongFileKind },
    });
  }
}

/**
 * The database a backup file was dumped from (R3-45): the run that wrote it says, or once that
 * run's record is gone what was noted of the file (63.2); a file no run of 1.0 wrote (0.1.x's)
 * belongs to the schedule writing to its folder; otherwise the service's own database. Null for
 * MongoDB means every database.
 */
export async function sourceDatabases(
  db: Db,
  row: ServiceRow,
  keys: readonly string[],
  destinationId: string,
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (keys.length === 0 || !namesDatabases(row.kind)) return out;
  const fallback = ownDatabase(row);
  // An older run of a database other than MongoDB left the name out: it dumped the default.
  const named = (name: string | null) => name || (row.kind === "mongodb" ? null : fallback);
  const noted = await db
    .selectFrom("backup_file as f")
    .innerJoin("backup_schedule as s", "s.id", "f.schedule_id")
    .select(["f.key", "f.database_name"])
    .where("s.service_id", "=", row.id)
    .where("f.key", "in", [...keys])
    .where("f.database_name", "is not", null)
    .orderBy("f.created_at")
    .execute();
  for (const file of noted) out.set(file.key, named(file.database_name));
  // A run that failed after its upload (older files couldn't be deleted) names its file as well.
  const written = await db
    .selectFrom("backup_run")
    .select(["file_key", "database_name"])
    .where("service_id", "=", row.id)
    .where("operation", "=", "backup")
    .where("status", "in", ["succeeded", "failed"])
    .where("file_key", "in", [...keys])
    .orderBy("created_at")
    .execute();
  for (const run of written) out.set(run.file_key as string, named(run.database_name));
  const schedules = await db
    .selectFrom("backup_schedule")
    .select(["folder", "database_name"])
    .where("service_id", "=", row.id)
    .where("kind", "=", "database")
    .orderBy(sql`destination_id = ${destinationId}`)
    .orderBy("created_at", "desc")
    .execute();
  // Later rows win: the same destination's, then the oldest schedule of the folder.
  const byFolder = new Map(schedules.map((item) => [item.folder, item.database_name]));
  for (const key of keys) {
    if (out.has(key)) continue;
    const folder = key.split("/").slice(1, -1).join("/");
    out.set(key, byFolder.has(folder) ? (byFolder.get(folder) ?? fallback) : fallback);
  }
  return out;
}

export async function sourceDatabaseOf(
  db: Db,
  row: ServiceRow,
  key: string,
  destinationId: string,
): Promise<string | null> {
  return (await sourceDatabases(db, row, [key], destinationId)).get(key) ?? null;
}

/** Starts a restore in the background (spec 08 8.3 steps 2–4, 17.3 Restore; 53.4). */
export async function startRestore(
  services: ControlServices,
  actor: WorkspaceActor,
  serviceId: string,
  input: RestoreRequest,
  requestKey: string | null = null,
): Promise<StartedRestore> {
  const context = await serviceFor(services, actor, serviceId, "service.restore");
  const { row } = context;
  // A retried request gets the restore it already started.
  const repeated = async (): Promise<StartedRestore | null> => {
    if (!requestKey) return null;
    const earlier = await services.db
      .selectFrom("backup_run")
      .selectAll()
      .where(input.newName === undefined ? "service_id" : "source_service_id", "=", row.id)
      .where("operation", "=", "restore")
      .where("request_key", "=", requestKey)
      .executeTakeFirst();
    if (!earlier) return null;
    return {
      run: await new RunReaders(services.db, actor.access).view(earlier),
      message: BACKUP_MESSAGES.restoreStarted,
      ...(earlier.into_copy && earlier.service_id
        ? { newService: { id: earlier.service_id, name: earlier.service_name } }
        : {}),
    };
  };
  const earlier = await repeated();
  if (earlier) return earlier;
  checkRestoreKey(row, input.key);
  // A volume shared with an app the person wasn't given, or a backup of one, isn't theirs to
  // restore: answered as a volume this service doesn't mount, or a file not in the list (32.23a).
  const hidden = await hiddenVolumes(services.db, row, actor.access);
  if (isFileOfVolumes(input.key.slice(input.key.lastIndexOf("/") + 1), hidden)) {
    throw new AppError("invalid_request", BACKUP_MESSAGES.wrongFileKind, {
      fields: { key: BACKUP_MESSAGES.wrongFileKind },
    });
  }
  if (input.volume && hidden.has(input.volume)) {
    throw new AppError("forbidden", BACKUP_MESSAGES.notMounted, {
      fields: { volume: BACKUP_MESSAGES.notMounted },
    });
  }
  const kind = backupKindOf(row.kind);
  if (input.newName !== undefined) {
    if (kind !== "database") {
      throw new AppError("invalid_request", BACKUP_MESSAGES.restoreNewOnlyDatabases);
    }
    await requireNewDatabaseRights(services.db, actor, row);
  } else if (input.confirm.trim() !== row.name) {
    throw new AppError("invalid_request", confirmServiceNameMessage(row.name), {
      fields: { confirm: confirmServiceNameMessage(row.name) },
    });
  }
  await actor.access.require("destinations.use");
  await requireDestinationFor(services, actor, row, input.destinationId);
  const destination = await loadDestination(services, actor.workspace.id, input.destinationId);
  let volume: string | null = null;
  let source: string | null = null;
  let database: string | null = null;
  if (kind === "volume") {
    if (!input.volume) {
      throw new AppError("invalid_request", "Pick the volume to restore into.", {
        fields: { volume: "Pick the volume to restore into." },
      });
    }
    // Checked before anything runs, and again by the runner when it starts (spec 17.3). A
    // volume the service mounts that isn't on the server yet is made by the restore (R3-52).
    const check = await checkVolume(services, row, input.volume, { allowMissing: true });
    if (check.others.length > 0) {
      throw new AppError("conflict", BACKUP_MESSAGES.sharedVolume, {
        fields: { volume: BACKUP_MESSAGES.sharedVolume },
      });
    }
    // Shared with other apps: the person must be able to restore every one of them (32.15).
    checkSharerRights(actor.access, check.sharers, "service.restore");
    volume = input.volume;
  } else if (namesDatabases(row.kind)) {
    source = await sourceDatabaseOf(services.db, row, input.key, destination.id);
    database = input.database ? input.database : source;
    checkDatabaseChoice(row, database);
  }
  const wanted: NewRun = {
    workspaceId: actor.workspace.id,
    scheduleId: null,
    serviceId: row.id,
    operation: "restore",
    kind: kind as "database" | "volume",
    serviceKind: row.kind,
    serviceName: row.name,
    appName: row.app_name,
    projectName: context.projectName,
    environmentName: context.environmentName,
    serverId: row.server_id,
    destinationId: destination.id,
    destinationName: destination.name,
    databaseName: database,
    sourceDatabase: source,
    volumeName: volume,
    fileKey: input.key,
    trigger: "manual",
    dueAt: null,
    requestedBy: actor.personId,
    requestKey,
    exclusive: true,
  };
  if (input.newName !== undefined) {
    try {
      return await restoreIntoNew(services, actor, row, input.newName, wanted);
    } catch (error) {
      // The same request sent twice at once: the first one took the name.
      const first = await repeated();
      if (first) return first;
      throw error;
    }
  }
  const run = await requestRestoreRun(services.db, wanted);
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "backup.restore-requested",
    workspaceId: actor.workspace.id,
    target: { kind: "service", id: row.id },
    details: { runId: run.id, destination: destination.name, key: input.key, volume, database },
  });
  return {
    run: await new RunReaders(services.db, actor.access).view(run),
    message: BACKUP_MESSAGES.restoreStarted,
  };
}
