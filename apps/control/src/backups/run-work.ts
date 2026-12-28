import {
  AppError,
  BACKUP_MESSAGES,
  type DatabaseBackupKind,
  type DatabaseKind,
} from "@nearzero/shared";
import { RunnerCommandError } from "../runners/hub.ts";
import { readDatabaseSettings } from "../service-runtime/databases.ts";
import { reasonOf, type ServerOps } from "../service-runtime/server-ops.ts";
import { loadService, type ServiceRow, secretsContext } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { type LoadedDestination, loadDestination } from "./destinations.ts";
import { oldRunnerMessage, runnerTooOld } from "./places.ts";
import type { RunRow } from "./runs.ts";
import { namesDatabases } from "./schedules.ts";

/** What the jobs of backups, restores and restore tests share: a run's service and destination. */

/** Ends a run with these words. */
export class RunFailure extends Error {}

/** The key a run's work goes under on its runner, so a restart can follow it again (B2-20). */
export function workKey(runId: string): string {
  return `backup:${runId}`;
}

export interface Secrets {
  password?: string;
  rootPassword?: string;
}

export type ServiceWithSecrets = ServiceRow & { secrets_sealed: string | null };

export function openDatabaseSecrets(services: ControlServices, row: ServiceWithSecrets): Secrets {
  if (!row.secrets_sealed) return {};
  const opened = services.secrets.open(row.secrets_sealed, secretsContext(row.id));
  if (!opened.ok) {
    throw new RunFailure(
      "This database's password was saved with another install secret and can't be read any more.",
    );
  }
  return JSON.parse(opened.value) as Secrets;
}

export async function serviceWithSecrets(
  services: ControlServices,
  run: RunRow,
  serviceId: string | null = run.service_id,
): Promise<ServiceWithSecrets> {
  if (!serviceId) throw new RunFailure("The service was deleted.");
  const row = await loadService(services.db, run.workspace_id, serviceId);
  if (!row) throw new RunFailure("The service was deleted.");
  const sealed = await services.db
    .selectFrom("service")
    .select("secrets_sealed")
    .where("id", "=", row.id)
    .executeTakeFirstOrThrow();
  return { ...row, secrets_sealed: sealed.secrets_sealed };
}

export async function destinationOf(
  services: ControlServices,
  run: RunRow,
): Promise<LoadedDestination> {
  if (!run.destination_id) throw new RunFailure("The destination was deleted.");
  try {
    return await loadDestination(services, run.workspace_id, run.destination_id);
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") {
      throw new RunFailure("The destination was deleted.");
    }
    throw new RunFailure(reasonOf(error));
  }
}

/**
 * The database's running container. Work followed again after a restart already has it, and the
 * database may be stopped just then (its data folder is being copied, R3-51), so it isn't asked
 * for: what follows such work again starts nothing with it.
 */
export async function runningContainer(ops: ServerOps, serviceId: string): Promise<string> {
  if (ops.resuming) return "";
  const containers = await ops.serviceContainers(serviceId);
  const running = containers.find((container) => container.state === "running");
  if (!running) throw new RunFailure(BACKUP_MESSAGES.notRunning);
  return running.id;
}

/**
 * The container a restore goes into. A Redis whose data is damaged doesn't start, and that is when
 * its backup is needed: its restore replaces the data folder, so it works on a stopped one too.
 */
export async function restoreContainer(ops: ServerOps, row: ServiceRow): Promise<string> {
  if (row.kind !== "redis" || ops.resuming) return runningContainer(ops, row.id);
  const containers = await ops.serviceContainers(row.id);
  const chosen = containers.find((container) => container.state === "running") ?? containers[0];
  if (!chosen) throw new RunFailure(BACKUP_MESSAGES.notDeployed);
  return chosen.id;
}

export interface DatabaseParams {
  kind: DatabaseBackupKind;
  database: string | null;
  user: string | null;
  password: string;
  rootPassword: string | null;
  port: number;
  dataVolume: string;
}

/**
 * How the runner reaches the database. A backup dumps the schedule's database, or the
 * service's own; a restore loads into exactly the run's database (R3-45: for MongoDB, none named
 * means every database the file holds, not the service's own).
 */
export function databaseParams(
  row: ServiceRow,
  secrets: Secrets,
  database: string | null,
  exact = false,
): DatabaseParams {
  const kind = row.kind as DatabaseBackupKind;
  const settings = readDatabaseSettings(row.kind as DatabaseKind, row.settings, row.app_name);
  return {
    kind,
    database: !namesDatabases(kind)
      ? null
      : exact && kind === "mongodb"
        ? database
        : (database ?? settings.databaseName),
    user: settings.user,
    password: secrets.password ?? "",
    rootPassword: secrets.rootPassword ?? null,
    port: settings.port,
    dataVolume: settings.dataVolume,
  };
}

/**
 * How the runner reads the role names of a live Postgres (spec 53.3), so a dump that names them
 * loads into another server; null when there's nothing to read them from.
 */
export function rolesSource(row: ServiceRow, secrets: Secrets, container: string | undefined) {
  if (row.kind !== "postgres" || !container || !secrets.password) return null;
  const settings = readDatabaseSettings("postgres", row.settings, row.app_name);
  return {
    container,
    user: settings.user ?? "postgres",
    password: secrets.password,
    port: settings.port,
  };
}

/** "Update the runner", when a run failed because its server's runner is older than its storage. */
export async function tooOldReason(
  services: ControlServices,
  run: RunRow,
  error: unknown,
): Promise<string | null> {
  if (!(error instanceof RunnerCommandError) || !run.destination_id) return null;
  const row = await services.db
    .selectFrom("backup_destination")
    .select("provider")
    .where("id", "=", run.destination_id)
    .executeTakeFirst();
  if (!row) return null;
  // A runner from before 66.8 doesn't know Redis as a database.
  if (error.runnerCode === "invalid" && run.kind === "database" && run.service_kind === "redis") {
    return oldRunnerMessage("backups of Redis");
  }
  return runnerTooOld(row.provider, error);
}

/** libSQL with namespaces is backed up as an archive of its data folder (R3-51). */
export function archivesDataFolder(row: ServiceRow): boolean {
  return (
    row.kind === "libsql" && readDatabaseSettings("libsql", row.settings, row.app_name).namespaces
  );
}
