import {
  AppError,
  BACKUP_MESSAGES,
  type DatabaseBackupKind,
  destinationSecrets,
  type RestoreTestAnswer,
  restoreTestFound,
  VERSION,
} from "@nearzero/shared";
import { z } from "zod";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { DeferJob, defineJob } from "../jobs/definition.ts";
import type { Logger } from "../log.ts";
import { HubStopping, RunnerCommandError, targetOf } from "../runners/hub.ts";
import { serverRestarting } from "../server-setup/server-restart-state.ts";
import {
  databaseContainer,
  readDatabaseSettings,
  readinessCheck,
} from "../service-runtime/databases.ts";
import { Cancelled, NotResumable, reasonOf, ServerOps } from "../service-runtime/server-ops.ts";
import { generatePassword } from "../services/generate.ts";
import type { ControlServices } from "../services.ts";
import { variablesForDeploy } from "../variables/deploy.ts";
import { emitBackupEvent } from "./events.ts";
import { checkRestoreKey } from "./files.ts";
import { oldRunnerMessage } from "./places.ts";
import { RunReaders } from "./readers.ts";
import {
  databaseParams,
  destinationOf,
  openDatabaseSecrets,
  rolesSource,
  serviceWithSecrets,
  tooOldReason,
  workKey,
} from "./run-work.ts";
import {
  claimTest,
  finishRun,
  holdRun,
  latestTests,
  publishStatus,
  RunLog,
  type RunOutcome,
  type RunRow,
  type RunView,
  requestTestRun,
  TEST_JOB_KIND,
} from "./runs.ts";
import {
  loadScheduleContext,
  requireDestination,
  requireSharerRights,
  type ScheduleRow,
  type ServiceContext,
  scheduleFor,
} from "./schedules.ts";

/**
 * Restore tests (spec 53.2): whether a schedule's newest file can be restored, tried on the
 * service's own server without touching the service. Once a week after a backup that succeeded,
 * and by hand. Only the backup's own fault is a failure; everything that merely kept the test
 * from being made (a full disk, a server that isn't connected, a restart) ends it as "Not
 * tested", with the reason, and tells nobody.
 */

export const TEST_STOPPED = "Nearzero stopped while the backup was being tested. Test it again.";

/** A week, less half a day: a weekly schedule's backup never lands just before its test is due. */
const TEST_EVERY_MS = 6.5 * 24 * 3_600_000;
/** A test that takes longer than this is given up. */
const TEST_TIMEOUT_MS = 6 * 3_600_000;

const MB = 1024 * 1024;
/** What the second database may use. */
const TEST_MEMORY: Record<DatabaseBackupKind, number> = {
  postgres: 512 * MB,
  libsql: 512 * MB,
  redis: 1024 * MB,
  mysql: 1024 * MB,
  mariadb: 1024 * MB,
  mongodb: 1024 * MB,
};

/** The run that wrote the schedule's newest file, wherever the schedule writes now. */
async function newestFile(db: Db, scheduleId: string): Promise<RunRow | null> {
  const row = await db
    .selectFrom("backup_run")
    .selectAll()
    .where("schedule_id", "=", scheduleId)
    .where("operation", "=", "backup")
    // A run whose older files couldn't be deleted failed, but its own file is there.
    .where("status", "in", ["succeeded", "failed"])
    .where("file_key", "is not", null)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ?? null;
}

/** Adds a test of the file `source` wrote; null when the schedule already has one open. */
async function requestTest(
  db: Db,
  schedule: ScheduleRow,
  service: ServiceContext,
  source: RunRow,
  by: { trigger: "schedule" | "manual"; personId: string | null; requestKey: string | null },
): Promise<RunRow | null> {
  return requestTestRun(db, {
    workspaceId: schedule.workspace_id,
    scheduleId: schedule.id,
    serviceId: service.row.id,
    operation: "test",
    kind: source.kind,
    serviceKind: service.row.kind,
    serviceName: service.row.name,
    appName: service.row.app_name,
    projectName: service.projectName,
    environmentName: service.environmentName,
    serverId: service.row.server_id,
    destinationId: source.destination_id as string,
    destinationName: source.destination_name,
    databaseName: source.database_name,
    volumeName: source.volume_name,
    fileKey: source.file_key,
    trigger: by.trigger,
    dueAt: null,
    requestedBy: by.personId,
    requestKey: by.requestKey,
  });
}

/**
 * After a backup that succeeded: its file is tested when the schedule asks for it and its last
 * test, whatever came of it, is over six and a half days old. Never fails the backup.
 */
export async function testAfterBackup(
  services: ControlServices,
  log: Logger,
  run: RunRow,
  now = Date.now(),
): Promise<void> {
  if (run.operation !== "backup" || run.status !== "succeeded" || !run.schedule_id) return;
  try {
    const context = await loadScheduleContext(services.db, run.schedule_id);
    if (!context?.schedule.test_weekly || !run.file_key || !run.destination_id) return;
    const tests = (await latestTests(services.db, [run.schedule_id])).get(run.schedule_id);
    if (tests?.open) return;
    if (tests?.last && now - new Date(tests.last.created_at).getTime() < TEST_EVERY_MS) return;
    const requested = await requestTest(services.db, context.schedule, context.service, run, {
      trigger: "schedule",
      personId: null,
      requestKey: null,
    });
    if (requested) await publishStatus(services.db, requested.id);
  } catch (error) {
    log.warn("couldn't add the restore test", { runId: run.id, error });
  }
}

/** "Test restore now": for whoever may run the backup, on the schedule's newest file. */
export async function testRestoreNow(
  services: ControlServices,
  actor: WorkspaceActor,
  scheduleId: string,
  requestKey: string | null = null,
): Promise<{ run: RunView; message: string }> {
  const { schedule, service } = await scheduleFor(services, actor, scheduleId);
  const readers = new RunReaders(services.db, actor.access);
  const answer = async (run: RunRow, message: string) => ({
    run: await readers.view(run),
    message,
  });
  // A retried request (a proxy or a client after a timeout) gets the test it already started.
  const repeated = async () =>
    requestKey === null
      ? undefined
      : services.db
          .selectFrom("backup_run")
          .selectAll()
          .where("schedule_id", "=", schedule.id)
          .where("operation", "=", "test")
          .where("request_key", "=", requestKey)
          .executeTakeFirst();
  const earlier = await repeated();
  if (earlier) return answer(earlier, BACKUP_MESSAGES.testStarted);
  const source = await newestFile(services.db, schedule.id);
  if (!source?.destination_id) throw new AppError("conflict", BACKUP_MESSAGES.nothingToTest);
  await requireDestination(services, actor, source.destination_id, source.destination_id);
  if (source.volume_name) {
    await requireSharerRights(services, actor, service.row, source.volume_name);
  }
  const run = await requestTest(services.db, schedule, service, source, {
    trigger: "manual",
    personId: actor.personId,
    requestKey,
  });
  if (!run) {
    const again = await repeated();
    if (again) return answer(again, BACKUP_MESSAGES.testStarted);
    throw new AppError("conflict", BACKUP_MESSAGES.testRunning);
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "backup.test-requested",
    workspaceId: actor.workspace.id,
    target: { kind: "backup_run", id: run.id },
    details: { scheduleId: schedule.id, serviceId: service.row.id, key: source.file_key },
  });
  return answer(run, BACKUP_MESSAGES.testStarted);
}

/**
 * The service's variables a test's database gets too: those a new database is made with, such as
 * POSTGRES_INITDB_ARGS (its encoding and locale), without which a sound backup may not load. No
 * other one is: some have a database follow another server, join a cluster or write its log into
 * an archive, and those are the live one's.
 */
const MADE_WITH = /^(?:LANG|LANGUAGE|LC_[A-Z]+|TZ|PGTZ|[A-Z]+_INITDB_[A-Z_]+)$/;

async function madeWith(
  services: ControlServices,
  serviceId: string,
): Promise<Record<string, string>> {
  // Variables that can't be resolved fail a deploy; a test goes on without them.
  const found = await variablesForDeploy(services.db, services.secrets, serviceId, "runtime");
  if (!found.ok) return {};
  return Object.fromEntries(
    found.variables
      .filter(({ name, value }) => MADE_WITH.test(name) && value.length <= 4_096)
      .map(({ name, value }) => [name, value]),
  );
}

/** Has the service's server test the run's file. */
async function test(
  services: ControlServices,
  run: RunRow,
  log: RunLog,
  ops: ServerOps,
): Promise<RestoreTestAnswer> {
  const row = await serviceWithSecrets(services, run);
  const key = run.file_key as string;
  checkRestoreKey(row, key);
  const destination = await destinationOf(services, run);
  log.hide(destinationSecrets(destination.runner));
  log.line(`Testing ${key} from ${destination.name}.`);
  const output = (text: string) => log.output(text);
  const work = { key: workKey(run.id) };
  if (run.kind === "volume") {
    return (await ops.stream(
      "restore.test-volume",
      { runId: run.id, destination: destination.runner, key },
      output,
      TEST_TIMEOUT_MS,
      work,
    )) as RestoreTestAnswer;
  }
  const kind = row.kind as DatabaseBackupKind;
  const live = openDatabaseSecrets(services, row);
  // The second database is the service's own kind of database with passwords of its own, and
  // without what only makes sense beside others (a replica set, a libSQL replica).
  const secrets = {
    password: generatePassword(),
    ...(live.rootPassword ? { rootPassword: generatePassword() } : {}),
  };
  const params = databaseParams(row, secrets, run.database_name, true);
  const saved = readDatabaseSettings(kind, row.settings, row.app_name);
  const settings = {
    ...saved,
    databaseName: params.database ?? saved.databaseName,
    replicaSet: false,
    nodeRole: "primary" as const,
    primaryUrl: null,
  };
  const container = databaseContainer(kind, settings, secrets);
  const variables = await madeWith(services, row.id);
  log.hide([live.password, live.rootPassword, ...container.secrets, ...Object.values(variables)]);
  const containers = await ops.serviceContainers(row.id);
  const running = containers.find((item) => item.state === "running");
  return (await ops.stream(
    "restore.test-database",
    {
      runId: run.id,
      ...params,
      container: (running ?? containers[0])?.id ?? null,
      image: settings.image,
      env: { ...variables, ...container.env },
      mountPath: container.mountPath,
      ready: readinessCheck(kind, settings, secrets),
      memoryBytes: TEST_MEMORY[kind],
      sourceDatabase: run.database_name,
      destination: destination.runner,
      key,
      rolesFrom: rolesSource(row, live, running?.id),
    },
    output,
    TEST_TIMEOUT_MS,
    work,
  )) as RestoreTestAnswer;
}

function outcomeOf(run: RunRow, answer: RestoreTestAnswer): RunOutcome {
  if (answer.result !== "passed") {
    return {
      status: answer.result === "failed" ? "failed" : "cancelled",
      error: answer.reason,
    };
  }
  return {
    status: "succeeded",
    note: restoreTestFound(run.kind, run.service_kind, answer.items, answer.unpackedBytes),
    sizeBytes: answer.bytes,
  };
}

/** Carries out one claimed test and records how it ended. */
export async function executeTest(
  services: ControlServices,
  run: RunRow,
  signal: AbortSignal,
  log: Logger,
  resume = false,
): Promise<RunRow | null> {
  const runLog = await RunLog.open(services.db, run);
  runLog.line(
    resume
      ? `Nearzero restarted while this restore test ran; following it again (Nearzero ${VERSION}).`
      : `Initializing restore test (Nearzero ${VERSION})`,
  );
  await publishStatus(services.db, run.id);
  const ops = new ServerOps(services, targetOf(run.server_id), signal, { resume });
  let outcome: RunOutcome;
  try {
    await ops.runnerReady();
    outcome = outcomeOf(run, await test(services, run, runLog, ops));
  } catch (error) {
    if (error instanceof HubStopping) {
      // The test goes on on its server; the job's next attempt follows it again (B2-20).
      runLog.line("Nearzero is restarting; the test goes on and is followed again once it's back.");
      await runLog.flush();
      throw error;
    }
    const reason =
      error instanceof Cancelled || error instanceof NotResumable
        ? TEST_STOPPED
        : error instanceof RunnerCommandError && error.runnerCode === "unsupported"
          ? oldRunnerMessage("restore tests")
          : ((await tooOldReason(services, run, error)) ?? reasonOf(error));
    outcome = { status: "cancelled", error: reason };
  }
  runLog.line(
    outcome.status === "succeeded"
      ? `Passed: ${outcome.note}.`
      : `${outcome.status === "failed" ? "Failed" : "Not tested"}: ${outcome.error}`,
  );
  await runLog.flush();
  const finished = await finishRun(services.db, run.id, outcome);
  if (finished) {
    await emitBackupEvent(services.db, log, finished);
    await publishStatus(services.db, run.id);
  }
  return finished;
}

export function runTestJob(services: ControlServices) {
  return defineJob({
    kind: TEST_JOB_KIND,
    payload: z.object({ runId: z.string().uuid() }),
    maxAttempts: 2,
    // Lanes of its own: a test never holds one a backup needs (spec 53.2).
    lane: "test",
    async run({ runId }, { job, signal, log }) {
      const current = await services.db
        .selectFrom("backup_run")
        .selectAll()
        .where("id", "=", runId)
        .executeTakeFirst();
      if (!current) return;
      if (current.status === "running") {
        // As for a backup (B2-20): followed again after a restart, never started twice.
        if (current.job_id === job.id && job.attempt > 1) {
          await executeTest(services, current, signal, log, true);
        }
        return;
      }
      if (current.status !== "queued") return;
      await holdRun(services.db, runId, job.id);
      if (await serverRestarting(services.db, targetOf(current.server_id), log)) {
        throw new DeferJob(10_000, "the server is restarting");
      }
      const claimed = await claimTest(services.db, runId);
      if (claimed === null) return;
      if (claimed === "wait") {
        throw new DeferJob(60_000, "another restore test is running on this server");
      }
      await executeTest(services, claimed, signal, log);
    },
  });
}
