import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { BACKUP_MESSAGES } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { registerDestinationObjects } from "../src/backups/destinations.ts";
import { lateBackups, lateSince, tellLateBackups } from "../src/backups/late.ts";
import { TEST_STOPPED, testAfterBackup } from "../src/backups/restore-tests.ts";
import { pruneRuns, type RunRow } from "../src/backups/runs.ts";
import { followTimeZones, recoverRuns } from "../src/backups/scheduler.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { forgetSchedulesStarted, markSchedulesStarted } from "../src/jobs/started.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { buildMessage } from "../src/notifications/messages.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { workOnServer } from "../src/server-setup/runner-update.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { BackupRunner } from "./support/backup-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Backups you can trust (spec 53): late backups are told about once and shown until one finishes,
 * and restore tests run weekly or by hand beside the backups, against a fake runner that speaks
 * the real protocol. What the runner does for a test is in runner/test.
 */

setDefaultTimeout(60_000);

const SECRET = "secret-KEY-do-not-show-0123456789";
const DAY = 24 * 3_600_000;

let h: Harness;
let runner: BackupRunner;
let worker: JobWorker;
let owner: Browser;

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  registerDestinationObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await BackupRunner.connect(h.test.db, h.services.runners, null, "Asia/Kolkata");
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
});

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, backup_run, project, notification_outbox cascade`.execute(h.test.db);
  runner.reset();
  await runner.ensureRow(h.test.db);
  owner = await setUpNamedOwner(h);
});

async function runJobs(): Promise<number> {
  let ran = 0;
  while (await worker.runOnce()) ran++;
  return ran;
}

async function until(done: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("it never happened");
    await Bun.sleep(10);
  }
}

async function addDestination(name = "Offsite") {
  const reply = await owner.post("/backup-destinations", {
    name,
    provider: "minio",
    endpoint: "http://minio.internal:9000",
    bucket: "acme-backups",
    region: "us-east-1",
    accessKeyId: "AKIA-TEST-ACCESS-1234",
    secretAccessKey: SECRET,
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.destination as { id: string; name: string };
}

async function database(
  name = "db",
  kind = "postgres",
  settings: Record<string, unknown> | undefined = undefined,
) {
  const { environments, projectId } = await makeProject(owner, `Shop ${name}`);
  const created = await makeService(owner, environments.development as string, {
    kind,
    name,
    ...(settings ? { settings } : {}),
  });
  const service = created.service as { id: string; appName: string; name: string };
  return { ...service, projectId, environmentId: environments.development as string };
}

async function schedule(serviceId: string, body: Record<string, unknown> = {}): Promise<string> {
  const reply = await owner.post(`/services/${serviceId}/backup-schedules`, {
    folder: "daily",
    cron: "0 3 * * *",
    keep: null,
    ...body,
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.schedule.id as string;
}

async function runNow(scheduleId: string) {
  const reply = await owner.post(`/backup-schedules/${scheduleId}/run`, {});
  expect(reply.status).toBe(202);
  return reply.body.run.id as string;
}

/** A database with one schedule, its container on the server. */
async function backedUp(body: Record<string, unknown> = {}, kind = "postgres") {
  const destination = await addDestination();
  const db = await database("db", kind);
  const container = runner.addContainer(db.id);
  runner.data.set(container, "rows");
  const id = await schedule(db.id, { destinationId: destination.id, ...body });
  return { db, id, container, destination };
}

const rowOf = async (serviceId: string) =>
  (await owner.get(`/services/${serviceId}/backups`)).body.schedules[0];

const testsOf = (scheduleId: string): Promise<RunRow[]> =>
  h.test.db
    .selectFrom("backup_run")
    .selectAll()
    .where("schedule_id", "=", scheduleId)
    .where("operation", "=", "test")
    .orderBy("created_at")
    .execute();

const events = () =>
  h.test.db.selectFrom("notification_outbox").selectAll().orderBy("id").execute();

const logOf = async (runId: string) =>
  (await owner.get(`/backup-runs/${runId}/log`)).body.text as string;

/** As if the schedule had been there for `days`. */
async function agedBy(scheduleId: string, days: number): Promise<void> {
  await h.test.db
    .updateTable("backup_schedule")
    .set({ expected_from: new Date(Date.now() - days * DAY) })
    .where("id", "=", scheduleId)
    .execute();
}

describe("late backups (spec 53.1)", () => {
  test("a run is late one hour after its time, in the server's time zone", () => {
    const at = (text: string) => new Date(`2026-12-${text}:00Z`);
    // 03:00 in Kolkata is 21:30 the day before in UTC.
    const from = at("20T10:00");
    const late = (now: string) => lateSince("0 3 * * *", from, "Asia/Kolkata", at(now));
    expect(late("20T21:30")).toBeNull();
    expect(late("20T22:29")).toBeNull();
    expect(late("20T22:30")).toEqual(at("20T21:30"));
    // The first one missed is what it is waiting for, however long ago.
    expect(late("24T12:00")).toEqual(at("20T21:30"));
    expect(lateSince("0 3 * * *", from, "UTC", at("21T04:00"))).toEqual(at("21T03:00"));
    // Hourly: a run that finished at 10:20 waits for 11:00, late from 12:00.
    expect(lateSince("0 * * * *", at("20T10:20"), "UTC", at("20T11:59"))).toBeNull();
    expect(lateSince("0 * * * *", at("20T10:20"), "UTC", at("20T12:00"))).toEqual(at("20T11:00"));
    // A date that never comes is never late.
    expect(lateSince("0 0 30 2 *", from, "UTC", at("24T12:00"))).toBeNull();
  });

  test("people are told once, the row says so, and the next finished run clears it", async () => {
    const { db, id } = await backedUp({ testWeekly: false });
    expect((await rowOf(db.id)).lateSince).toBeNull();
    expect(await tellLateBackups(h.test.db, silentLogger)).toBe(0);
    await agedBy(id, 3);
    const since = (await rowOf(db.id)).lateSince as string;
    expect(Date.parse(since)).toBeLessThan(Date.now() - DAY);
    expect(await tellLateBackups(h.test.db, silentLogger)).toBe(1);
    expect(await tellLateBackups(h.test.db, silentLogger)).toBe(0);
    const [event, ...more] = await events();
    expect(more).toEqual([]);
    expect(event?.event).toBe("backup.database");
    expect(event?.payload).toMatchObject({
      result: "late",
      runId: null,
      scheduleId: id,
      dueAt: since,
      service: { id: db.id, name: "db" },
      project: "Shop db",
      destination: "Offsite",
      database: "postgres",
    });
    const message = buildMessage("backup.database", event?.payload ?? {}, {
      consoleUrl: null,
      workspaceSlug: null,
    });
    expect(message.title).toBe("Database backup is late: db");
    expect(message.tone).toBe("warning");
    expect(message.summary).toMatch(
      /^The backup due .+ 03:00 \(Asia\/Kolkata\) hasn't finished yet\. Look at the service's Backups tab\.$/,
    );
    expect(message.facts).toContainEqual({ label: "Result", value: "Late" });
    expect(JSON.stringify(event?.payload)).not.toContain(SECRET);

    await runNow(id);
    await runJobs();
    expect((await rowOf(db.id)).lateSince).toBeNull();
    expect(await tellLateBackups(h.test.db, silentLogger)).toBe(0);
  });

  test("one that fell due while Nearzero was stopped says why it never ran", async () => {
    const { id } = await backedUp({ testWeekly: false });
    await agedBy(id, 3);
    markSchedulesStarted(h.test.db);
    try {
      expect(await tellLateBackups(h.test.db, silentLogger)).toBe(1);
    } finally {
      forgetSchedulesStarted(h.test.db);
    }
    expect((await events())[0]?.payload.error).toMatch(
      /didn't run, because Nearzero was stopped then\. Run it now from the service's Backups tab\.$/,
    );
  });

  test("a failed run isn't late, a cancelled one doesn't count", async () => {
    const { db, id } = await backedUp({ testWeekly: false });
    await agedBy(id, 3);
    runner.dumpFails = "pg_dump: connection refused";
    const failed = await runNow(id);
    await runJobs();
    expect((await rowOf(db.id)).lastRun.status).toBe("failed");
    expect((await rowOf(db.id)).lateSince).toBeNull();
    // The failure sent its own message; no late one follows.
    expect(await tellLateBackups(h.test.db, silentLogger)).toBe(0);
    expect((await events()).map((event) => event.payload.result)).toEqual(["failed"]);
    await h.test.db
      .updateTable("backup_run")
      .set({ status: "cancelled" })
      .where("id", "=", failed)
      .execute();
    expect((await rowOf(db.id)).lateSince).not.toBeNull();
  });

  test("a paused schedule isn't late; switched on or given another time, it counts from now", async () => {
    const { db, id } = await backedUp({ testWeekly: false });
    await agedBy(id, 3);
    await owner.patch(`/backup-schedules/${id}`, { enabled: false });
    expect((await rowOf(db.id)).lateSince).toBeNull();
    await owner.patch(`/backup-schedules/${id}`, { enabled: true });
    expect((await rowOf(db.id)).lateSince).toBeNull();
    await agedBy(id, 3);
    expect((await rowOf(db.id)).lateSince).not.toBeNull();
    // Another setting changes nothing; another time starts the count again.
    await owner.patch(`/backup-schedules/${id}`, { keep: 5 });
    expect((await rowOf(db.id)).lateSince).not.toBeNull();
    await owner.patch(`/backup-schedules/${id}`, { cron: "0 4 * * *" });
    expect((await rowOf(db.id)).lateSince).toBeNull();
  });

  test("nothing is late while a backup or restore of the service is running", async () => {
    const { db, id } = await backedUp({ testWeekly: false });
    await agedBy(id, 3);
    runner.hold();
    await runNow(id);
    const working = runJobs();
    await until(async () => (await rowOf(db.id)).openRun?.status === "running");
    expect((await rowOf(db.id)).lateSince).toBeNull();
    runner.release();
    await working;
  });

  test("nor in the moment before a run that waited for another one starts", async () => {
    const { db, id } = await backedUp({ testWeekly: false });
    await runNow(id);
    await runJobs();
    await agedBy(id, 3);
    const ended = (at: Date) =>
      h.test.db
        .updateTable("backup_run")
        // Another schedule's run of this database, over an hour long, just ended.
        .set({ finished_at: at, schedule_id: null })
        .where("status", "=", "succeeded")
        .execute();
    await ended(new Date());
    await runNow(id);
    expect((await rowOf(db.id)).lateSince).toBeNull();
    expect(await tellLateBackups(h.test.db, silentLogger)).toBe(0);
    await ended(new Date(Date.now() - 5 * 60_000));
    expect((await rowOf(db.id)).lateSince).not.toBeNull();
  });

  test("a server's new time zone moves the next run, and nothing is late for it", async () => {
    const { id } = await backedUp({ testWeekly: false });
    const inZone = async (zone: string) => {
      await h.test.db
        .updateTable("runner")
        .set({ system: JSON.stringify({ timeZone: zone }) })
        .execute();
    };
    const next = async () =>
      (
        await h.test.db
          .selectFrom("backup_schedule")
          .select(["next_run_at", "expected_from"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).next_run_at?.toISOString();
    try {
      // Its last run finished at 03:05 UTC, and its next one is booked for 03:00 UTC.
      const finished = new Date("2026-12-20T03:05:00Z");
      const now = new Date("2026-12-20T22:35:00Z");
      await inZone("UTC");
      await h.test.db
        .updateTable("backup_schedule")
        .set({ expected_from: finished, next_run_at: new Date("2026-12-21T03:00:00Z") })
        .where("id", "=", id)
        .execute();
      expect(await followTimeZones(h.test.db, now)).toBe(0);
      expect(await lateBackups(h.test.db, { now })).toEqual([]);
      // In Kolkata 03:00 was 21:30 UTC, over an hour ago, but no run was due then.
      await inZone("Asia/Kolkata");
      expect(await lateBackups(h.test.db, { now })).toEqual([]);
      expect(await followTimeZones(h.test.db, now)).toBe(1);
      expect(await next()).toBe("2026-12-21T21:30:00.000Z");
      expect(await followTimeZones(h.test.db, now)).toBe(0);
      expect(await lateBackups(h.test.db, { now })).toEqual([]);
      // From then on it is late as any other.
      const later = new Date("2026-12-21T22:31:00Z");
      await h.test.db
        .updateTable("backup_schedule")
        .set({ next_run_at: new Date("2026-12-22T21:30:00Z") })
        .where("id", "=", id)
        .execute();
      expect((await lateBackups(h.test.db, { now: later })).map((late) => late.dueAt)).toEqual([
        new Date("2026-12-21T21:30:00Z"),
      ]);
    } finally {
      await inZone("Asia/Kolkata");
    }
  });

  test("a schedule beside a busy one keeps its last finished run however old it is", async () => {
    const { db, id, destination } = await backedUp({ testWeekly: false });
    await runNow(id);
    await runJobs();
    const busy = await schedule(db.id, {
      destinationId: destination.id,
      folder: "hourly",
      testWeekly: false,
    });
    const first = (await rowOf(db.id)).lastRun.id as string;
    await sql`
      insert into backup_run (workspace_id, schedule_id, service_id, operation, kind, service_kind,
        service_name, app_name, project_name, environment_name, destination_id, destination_name,
        trigger, status, created_at, finished_at)
      select workspace_id, ${busy}, service_id, operation, kind, service_kind, service_name,
        app_name, project_name, environment_name, destination_id, destination_name, trigger,
        'succeeded', now() + n * interval '1 minute', now()
      from backup_run, generate_series(1, 130) as n where id = ${first}`.execute(h.test.db);
    expect(await pruneRuns(h.test.db)).toBe(30);
    expect((await owner.get(`/backup-runs/${first}`)).status).toBe(200);
  });
});

describe("work that goes on while Nearzero restarts", () => {
  /** As a stop leaves it: the run's work goes on on its server, its job is to be tried again. */
  async function cutOff(runId: string, answer: unknown): Promise<void> {
    const job = await h.test.db
      .selectFrom("job")
      .select("id")
      .where(sql<string>`payload->>'runId'`, "=", runId)
      .executeTakeFirstOrThrow();
    await h.test.db.updateTable("job").set({ attempts: 1 }).where("id", "=", job.id).execute();
    await h.test.db
      .updateTable("backup_run")
      .set({ status: "running", started_at: new Date(), job_id: job.id })
      .where("id", "=", runId)
      .execute();
    runner.going.set(runId, answer);
  }

  /** The job starts before the runner is back, as after every restart. */
  async function followed(runId: string): Promise<RunRow> {
    runner.disconnect();
    const working = runJobs();
    await Bun.sleep(400);
    const read = () =>
      h.test.db
        .selectFrom("backup_run")
        .selectAll()
        .where("id", "=", runId)
        .executeTakeFirstOrThrow();
    expect((await read()).status).toBe("running");
    await runner.reconnect();
    await working;
    return read();
  }

  test("a restore test is followed once the server's runner is back", async () => {
    const { id } = await backedUp({ testWeekly: false });
    await runNow(id);
    await runJobs();
    const reply = await owner.post(`/backup-schedules/${id}/test`, {});
    const runId = reply.body.run.id as string;
    await cutOff(runId, { result: "passed", bytes: 10, unpackedBytes: 1024 * 1024, items: 3 });
    const done = await followed(runId);
    expect(done.error).toBeNull();
    expect(done).toMatchObject({ status: "succeeded", note: "3 tables, 1.0 MB" });
    expect(runner.commandsOf("restore.test-database").map((item) => item.params)).toEqual([{}]);
  });

  test("so is a backup whose database is stopped for the copy, and its file is the schedule's", async () => {
    const { id, container } = await backedUp({ testWeekly: false });
    const runId = await runNow(id);
    const stopped = runner.containers.get(container);
    if (stopped) stopped.state = "exited";
    await cutOff(runId, { key: "shop/daily/written.sql.gz", bytes: 42 });
    const done = await followed(runId);
    expect(done.error).toBeNull();
    expect(done).toMatchObject({ status: "succeeded", file_key: "shop/daily/written.sql.gz" });
    const files = await h.test.db
      .selectFrom("backup_file")
      .select("key")
      .where("schedule_id", "=", id)
      .execute();
    expect(files).toEqual([{ key: "shop/daily/written.sql.gz" }]);
  });
});

describe("restore tests (spec 53.2)", () => {
  test("the first backup is tested, then once a week, and the row says what was found", async () => {
    const { db, id, container } = await backedUp();
    expect((await rowOf(db.id)).testWeekly).toBe(true);
    await runNow(id);
    await runJobs();
    const [first] = await testsOf(id);
    expect(first?.status).toBe("succeeded");
    expect(first?.trigger).toBe("schedule");
    const row = await rowOf(db.id);
    expect(row.lastTest).toMatchObject({
      operation: "test",
      statusLabel: "Passed",
      note: "12 tables, 48.0 MB",
      error: null,
    });
    expect(row.openTest).toBeNull();
    // The backup's own row isn't the test's.
    expect(row.lastRun.operation).toBe("backup");
    const [sent] = runner.commandsOf("restore.test-database");
    expect(sent?.params).toMatchObject({
      kind: "postgres",
      container,
      database: "postgres",
      sourceDatabase: "postgres",
      mountPath: "/var/lib/postgresql",
      memoryBytes: 512 * 1024 * 1024,
      key: row.lastRun.file.key,
      rolesFrom: { container, user: "postgres", port: 5432 },
    });

    // Two more backups the same week: no more tests.
    await runNow(id);
    await runJobs();
    expect(await testsOf(id)).toHaveLength(1);
    await h.test.db
      .updateTable("backup_run")
      .set({ created_at: new Date(Date.now() - 6.6 * DAY) })
      .where("id", "=", first?.id as string)
      .execute();
    await runNow(id);
    await runJobs();
    expect(await testsOf(id)).toHaveLength(2);
    // A passed test tells nobody.
    expect((await events()).map((event) => event.payload.result)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
  });

  test("the second database has passwords of its own, and no password reaches the log", async () => {
    const { id } = await backedUp({}, "mysql");
    await runNow(id);
    await runJobs();
    const dumped = runner.commandsOf("backup.database")[0]?.params as Record<string, string>;
    const tested = runner.commandsOf("restore.test-database")[0]?.params as Record<string, unknown>;
    const env = tested.env as Record<string, string>;
    expect(tested.password).not.toBe(dumped.password);
    expect(tested.rootPassword).not.toBe(dumped.rootPassword);
    expect(tested.password).toBe(env.MYSQL_PASSWORD);
    expect(tested.rootPassword).toBe(env.MYSQL_ROOT_PASSWORD);
    expect(tested.memoryBytes).toBe(1024 * 1024 * 1024);
    expect(tested.rolesFrom).toBeNull();
    const [done] = await testsOf(id);
    const text = await logOf(done?.id as string);
    expect(text).toContain("Passed: 12 tables, 48.0 MB.");
    expect(text).toContain("Testing with password [redacted]");
    for (const secret of [tested.password, tested.rootPassword, dumped.password, SECRET])
      expect(text).not.toContain(secret as string);
  });

  test("a MongoDB replica set and a libSQL replica are tested as one plain database", async () => {
    const destination = await addDestination();
    const mongo = await database("mongo", "mongodb", { replicaSet: true });
    runner.addContainer(mongo.id);
    await runNow(await schedule(mongo.id, { destinationId: destination.id }));
    const libsql = await database("lib", "libsql", {
      nodeRole: "replica",
      primaryUrl: "http://primary:5001",
    });
    runner.addContainer(libsql.id);
    await runNow(await schedule(libsql.id, { destinationId: destination.id }));
    await runJobs();
    const sent = runner.commandsOf("restore.test-database").map((command) => command.params);
    const of = (kind: string) => sent.find((params) => params.kind === kind);
    expect(of("mongodb")).toMatchObject({ database: null, sourceDatabase: null });
    expect(of("mongodb")).not.toHaveProperty("command");
    expect(of("libsql")?.env).toMatchObject({ SQLD_NODE: "primary" });
    expect(of("libsql")?.env).not.toHaveProperty("SQLD_PRIMARY_URL");
    expect(of("libsql")?.ready).toBeNull();
  });

  test("a failed test tells people, with the file and the reason", async () => {
    const { db, id } = await backedUp();
    runner.testAnswer = {
      result: "failed",
      reason: "The backup file is damaged: it can't be unpacked to its end.",
    };
    await runNow(id);
    await runJobs();
    expect((await rowOf(db.id)).lastTest).toMatchObject({
      statusLabel: "Failed",
      error: "The backup file is damaged: it can't be unpacked to its end.",
      note: null,
    });
    const told = (await events()).find((event) => event.payload.result === "test-failed");
    expect(told?.event).toBe("backup.database");
    const message = buildMessage("backup.database", told?.payload ?? {}, {
      consoleUrl: null,
      workspaceSlug: null,
    });
    expect(message.title).toBe("Restore test failed: db");
    expect(message.tone).toBe("failure");
    expect(message.summary).toContain("The backup file is damaged");
    expect(message.facts.map((fact) => fact.label)).toContain("Backup");
    // The backup itself still succeeded.
    expect((await rowOf(db.id)).lastRun.status).toBe("succeeded");
  });

  test("one that couldn't be made is Not tested, with the reason, and tells nobody", async () => {
    const { db, id } = await backedUp();
    runner.testAnswer = {
      result: "not-tested",
      reason: "Testing this backup needs 4 GB of free disk on the server, and 2 GB is free.",
    };
    await runNow(id);
    await runJobs();
    expect((await rowOf(db.id)).lastTest).toMatchObject({
      status: "cancelled",
      statusLabel: "Not tested",
      error: "Testing this backup needs 4 GB of free disk on the server, and 2 GB is free.",
    });
    // A runner from before restore tests.
    runner.testAnswer = null;
    runner.old = true;
    expect((await owner.post(`/backup-schedules/${id}/test`, {})).status).toBe(202);
    await runJobs();
    expect((await rowOf(db.id)).lastTest).toMatchObject({
      statusLabel: "Not tested",
      error: expect.stringContaining("runner is older than restore tests"),
    });
    runner.old = false;
    // A server that isn't connected.
    runner.disconnect();
    try {
      await owner.post(`/backup-schedules/${id}/test`, {});
      await runJobs();
      expect((await rowOf(db.id)).lastTest).toMatchObject({
        statusLabel: "Not tested",
        error: expect.stringContaining("isn't connected"),
      });
    } finally {
      await runner.reconnect();
    }
    expect((await events()).map((event) => event.payload.result)).toEqual(["succeeded"]);
  });

  test("a test never holds up a backup or a restore, and one runs at a time on a server", async () => {
    const { db, id, destination } = await backedUp();
    runner.holdTests();
    await runNow(id);
    // The jobs' own lanes, as in production: the test keeps its lane while backups go on.
    worker.start();
    try {
      await until(async () => (await rowOf(db.id)).openTest?.status === "running");
      expect(await workOnServer(h.test.db, "host")).toBe("a restore test");
      const second = await runNow(id);
      await until(async () => (await owner.get(`/backup-runs/${second}`)).body.run.finishedAt);
      expect((await owner.get(`/backup-runs/${second}`)).body.run.status).toBe("succeeded");
      const files = await owner.get(
        `/services/${db.id}/backup-files?destinationId=${destination.id}&folder=daily`,
      );
      const restored = await owner.post(`/services/${db.id}/restores`, {
        destinationId: destination.id,
        key: files.body.files[0].key,
        confirm: "db",
      });
      expect(restored.status).toBe(202);
      const restore = `/backup-runs/${restored.body.run.id}`;
      await until(async () => (await owner.get(restore)).body.run.finishedAt);
      expect((await owner.get(restore)).body.run.status).toBe("succeeded");
      // Another service's test on the same server waits for this one.
      const other = await database("other");
      runner.addContainer(other.id);
      const theirs = await schedule(other.id, { destinationId: destination.id });
      await runNow(theirs);
      await until(async () => (await testsOf(theirs)).length === 1);
      await Bun.sleep(300);
      expect((await testsOf(theirs))[0]?.status).toBe("queued");
      expect((await testsOf(id))[0]?.status).toBe("running");
      // Asked again meanwhile: the schedule has one test at a time.
      const again = await owner.post(`/backup-schedules/${id}/test`, {});
      expect(again.status).toBe(409);
      expect(again.body.error.message).toBe(BACKUP_MESSAGES.testRunning);
      runner.releaseTests();
      await until(async () => (await testsOf(id))[0]?.status === "succeeded");
    } finally {
      runner.releaseTests();
      await worker.stop();
    }
  });

  test("Test restore now: the newest file, whoever may run the backup, once per request", async () => {
    const { db, id, destination } = await backedUp({ testWeekly: false });
    const none = await owner.post(`/backup-schedules/${id}/test`, {});
    expect(none.status).toBe(409);
    expect(none.body.error.message).toBe(BACKUP_MESSAGES.nothingToTest);
    await runNow(id);
    await runJobs();
    // Switched off: nothing is tested by itself.
    expect(await testsOf(id)).toEqual([]);
    // The schedule writes elsewhere now; its newest file is still where it was written.
    const elsewhere = await addDestination("Elsewhere");
    await owner.patch(`/backup-schedules/${id}`, { destinationId: elsewhere.id });
    const headers = { "idempotency-key": "test-request-1" };
    const asked = await owner.request("POST", `/backup-schedules/${id}/test`, {}, headers);
    expect(asked.status).toBe(202);
    expect(asked.body.message).toBe(BACKUP_MESSAGES.testStarted);
    expect(asked.body.run).toMatchObject({ operation: "test", statusLabel: "Waiting" });
    expect(asked.body.run.destination.id).toBe(destination.id);
    await runJobs();
    const repeated = await owner.request("POST", `/backup-schedules/${id}/test`, {}, headers);
    expect(repeated.body.run.id).toBe(asked.body.run.id);
    expect(await testsOf(id)).toHaveLength(1);
    expect((await rowOf(db.id)).lastTest.statusLabel).toBe("Passed");
    const audit = await h.test.db
      .selectFrom("audit_event")
      .select("action")
      .where("action", "=", "backup.test-requested")
      .execute();
    expect(audit).toHaveLength(1);
    // Someone who sees the service but may not back up to destinations.
    const plain = await addMember(h, owner, "pat@example.com", {
      scope: {
        serviceIds: [db.id],
        projectIds: [db.projectId],
        environmentIds: [db.environmentId],
      },
    });
    expect((await plain.post(`/backup-schedules/${id}/test`, {})).status).toBe(403);
    // And someone who doesn't see it at all.
    const stranger = await addMember(h, owner, "sam@example.com", {});
    expect((await stranger.post(`/backup-schedules/${id}/test`, {})).status).toBe(404);
  });

  test("its database is made as the service's own is, with none of its other variables", async () => {
    const { db, id } = await backedUp({ testWeekly: false });
    const saved = await owner.put(`/services/${db.id}/variables`, {
      text: [
        "POSTGRES_INITDB_ARGS=--encoding=SQL_ASCII --locale=C",
        "LANG=de_DE.utf8",
        "POSTGRES_PASSWORD=not-this-one",
        "WALG_S3_PREFIX=s3://archive/live",
        "PATRONI_ETCD_HOSTS=etcd:2379",
      ].join("\n"),
    });
    expect(saved.status).toBeLessThan(300);
    await runNow(id);
    await runJobs();
    const reply = await owner.post(`/backup-schedules/${id}/test`, {});
    runner.testAnswer = { result: "passed", bytes: 1, unpackedBytes: 1, items: 1 };
    await runJobs();
    const env = runner.commandsOf("restore.test-database")[0]?.params.env as Record<string, string>;
    expect(env).toMatchObject({
      POSTGRES_INITDB_ARGS: "--encoding=SQL_ASCII --locale=C",
      LANG: "de_DE.utf8",
      POSTGRES_USER: "postgres",
    });
    expect(env.POSTGRES_PASSWORD).toMatch(/^[A-Za-z0-9]{16,}$/);
    expect(JSON.stringify(env)).not.toMatch(/WALG|PATRONI|not-this-one/);
    expect(await logOf(reply.body.run.id)).not.toContain("SQL_ASCII");
  });

  test("a volume's archive is read to its end, without a second container", async () => {
    const destination = await addDestination();
    const web = await database("web", "application", { image: "nginx:alpine", servicePort: 80 });
    await owner.put(`/services/${web.id}/mounts`, {
      mounts: [{ type: "volume", name: "files", containerPath: "/files" }],
    });
    const volume = `${web.appName}-files`;
    runner.addContainer(web.id, [{ name: volume, destination: "/files" }]);
    runner.volumeData.set(volume, "photos");
    const id = await schedule(web.id, { destinationId: destination.id, volume });
    await runNow(id);
    await runJobs();
    expect((await rowOf(web.id)).lastTest).toMatchObject({
      statusLabel: "Passed",
      note: "12 files, 48.0 MB",
      volume,
    });
    expect(runner.commandsOf("restore.test-volume")).toHaveLength(1);
    expect(runner.commandsOf("restore.test-database")).toHaveLength(0);
  });

  test("a test cut off by a stop is Not tested, and a waiting one whose job is gone starts", async () => {
    const { db, id } = await backedUp({ testWeekly: false });
    await runNow(id);
    await runJobs();
    await owner.post(`/backup-schedules/${id}/test`, {});
    await sql`delete from job`.execute(h.test.db);
    const stale = () =>
      h.test.db
        .updateTable("backup_run")
        .set({ updated_at: new Date(Date.now() - 5 * 60_000) })
        .where("operation", "=", "test")
        .execute();
    await stale();
    expect(await recoverRuns(h.services, silentLogger)).toBe(1);
    await runJobs();
    expect((await rowOf(db.id)).lastTest.statusLabel).toBe("Passed");
    await h.test.db
      .updateTable("backup_run")
      .set({ status: "running", finished_at: null })
      .where("operation", "=", "test")
      .execute();
    await sql`delete from job`.execute(h.test.db);
    await stale();
    expect(await recoverRuns(h.services, silentLogger)).toBe(1);
    expect((await rowOf(db.id)).lastTest).toMatchObject({
      statusLabel: "Not tested",
      error: TEST_STOPPED,
    });
    expect((await events()).map((event) => event.payload.result)).toEqual(["succeeded"]);
  });

  test("only a backup that succeeded is tested; deleting the schedule cancels a waiting test", async () => {
    const { id } = await backedUp();
    runner.dumpFails = "pg_dump: connection refused";
    await runNow(id);
    await runJobs();
    expect(await testsOf(id)).toEqual([]);
    runner.dumpFails = null;
    const done = await runNow(id);
    while (await worker.runOnce(["backups.run"])) {
      // Only the backup: its test stays waiting.
    }
    const [waiting] = await testsOf(id);
    expect(waiting?.status).toBe("queued");
    const row = await h.test.db
      .selectFrom("backup_run")
      .selectAll()
      .where("id", "=", done)
      .executeTakeFirstOrThrow();
    // One is open already, so nothing is added.
    await testAfterBackup(h.services, silentLogger, row);
    expect(await testsOf(id)).toHaveLength(1);
    await owner.delete(`/backup-schedules/${id}`);
    await runJobs();
    const after = await h.test.db
      .selectFrom("backup_run")
      .select("status")
      .where("id", "=", waiting?.id as string)
      .executeTakeFirst();
    expect(after?.status).toBe("cancelled");
    expect(runner.commandsOf("restore.test-database")).toHaveLength(0);
  });
});
