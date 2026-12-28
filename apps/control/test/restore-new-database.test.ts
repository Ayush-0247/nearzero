import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { ACCESS_MESSAGES, BACKUP_MESSAGES } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { registerDestinationObjects } from "../src/backups/destinations.ts";
import { recoverRuns } from "../src/backups/scheduler.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { BackupRunner } from "./support/backup-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, addServer, makeProject, makeService } from "./support/projects.ts";

/**
 * Restoring a backup into a new database (spec 53.4), against a fake runner that speaks the real
 * protocol: what is made, what is never touched, who may do it, and how it ends when something
 * goes wrong. What the runner does with the file is in runner/test.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: BackupRunner;
let worker: JobWorker;
let owner: Browser;
let server: string;

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  registerDestinationObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
    pollIntervalMs: 50,
  });
});

afterAll(async () => {
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  runner?.disconnect();
  await h.reset();
  await sql`truncate job, backup_run, project, server, runner, notification_outbox cascade`.execute(
    h.test.db,
  );
  owner = await setUpNamedOwner(h);
  server = await addServer(h, owner);
  runner = await BackupRunner.connect(h.test.db, h.services.runners, server);
});

async function until(done: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("it never happened");
    await Bun.sleep(25);
  }
}

async function addDestination() {
  const reply = await owner.post("/backup-destinations", {
    name: "Offsite",
    provider: "minio",
    endpoint: "http://minio.internal:9000",
    bucket: "acme-backups",
    region: "us-east-1",
    accessKeyId: "AKIA-TEST-ACCESS-1234",
    secretAccessKey: "secret-KEY-do-not-show-0123456789",
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.destination.id as string;
}

/** A database on the server with data and one backup of it, changed since. */
async function backedUp(kind = "postgres", settings: Record<string, unknown> = {}) {
  const destinationId = await addDestination();
  const { environments, projectId } = await makeProject(owner, "Shop");
  const environmentId = environments.development as string;
  const made = await makeService(owner, environmentId, {
    kind,
    name: "db",
    serverId: server,
    settings,
  });
  const id = made.service.id as string;
  const container = runner.addContainer(id);
  runner.data.set(container, "rows as backed up");
  const schedule = await owner.post(`/services/${id}/backup-schedules`, {
    destinationId,
    folder: "daily",
    cron: "0 3 * * *",
    keep: null,
    testWeekly: false,
  });
  if (schedule.status !== 201) throw new Error(JSON.stringify(schedule.body));
  await owner.post(`/backup-schedules/${schedule.body.schedule.id}/run`, {});
  while (await worker.runOnce()) {
    // Only the backup.
  }
  runner.data.set(container, "rows since");
  const files = await owner.get(
    `/services/${id}/backup-files?destinationId=${destinationId}&folder=daily`,
  );
  return {
    id,
    projectId,
    environmentId,
    destinationId,
    container,
    appName: made.service.appName as string,
    key: files.body.files[0].key as string,
  };
}

type Source = Awaited<ReturnType<typeof backedUp>>;

const restoreInto = (source: Source, newName: string, browser = owner, requestKey?: string) =>
  browser.request(
    "POST",
    `/services/${source.id}/restores`,
    { destinationId: source.destinationId, key: source.key, newName },
    requestKey ? { "idempotency-key": requestKey } : {},
  );

const run = async (id: string) => (await owner.get(`/backup-runs/${id}`)).body.run;
const logOf = async (id: string) => (await owner.get(`/backup-runs/${id}/log`)).body.text as string;

async function finished(runId: string) {
  worker.start();
  try {
    await until(async () => (await run(runId)).finishedAt !== null);
  } finally {
    await worker.stop();
  }
  return run(runId);
}

describe("restoring into a new database (spec 53.4)", () => {
  test("the same request sent twice at once starts one restore, answered to both", async () => {
    const source = await backedUp();
    const both = await Promise.all(
      [1, 2].map(() => restoreInto(source, "twin copy", owner, "twin-request-1")),
    );
    expect(both.map((answer) => answer.status)).toEqual([202, 202]);
    expect(both[1]?.body.run.id).toBe(both[0]?.body.run.id);
    expect(both[1]?.body.newService).toEqual(both[0]?.body.newService);
    // Another request for that name is still told it is taken.
    expect((await restoreInto(source, "twin copy", owner, "twin-request-2")).status).toBe(409);
    expect((await finished(both[0]?.body.run.id)).status).toBe("succeeded");
  });

  test("adds one beside the live one, starts it, loads the backup, and leaves the live one alone", async () => {
    const source = await backedUp();
    await owner.put(`/services/${source.id}/variables`, { text: "POSTGRES_INITDB_ARGS=-E UTF8\n" });
    const panel = (await owner.get(`/services/${source.id}/backups`)).body;
    expect(panel.newDatabaseName).toBe("db copy");
    const asked = await restoreInto(source, " db copy ", owner, "copy-request-1");
    expect(asked.status).toBe(202);
    expect(asked.body.newService.name).toBe("db copy");
    const copy = asked.body.newService.id as string;
    expect(copy).not.toBe(source.id);
    // The same request again is the same restore, not a second database.
    const again = await restoreInto(source, "db copy", owner, "copy-request-1");
    expect(again.body.newService.id).toBe(copy);
    expect(again.body.run.id).toBe(asked.body.run.id);

    const ended = await finished(asked.body.run.id);
    expect(ended).toMatchObject({ operation: "restore", status: "succeeded", error: null });
    const made = [...runner.containers.values()].find(
      (container) => container.labels["dev.nearzero.service"] === copy,
    );
    expect(runner.data.get(made?.id as string)).toBe("rows as backed up");
    expect(runner.data.get(source.container)).toBe("rows since");
    expect(runner.commandsOf("restore.database")).toEqual([]);
    const [sent] = runner.commandsOf("restore.new-database");
    expect(sent?.params).toMatchObject({
      container: made?.id,
      database: "postgres",
      sourceDatabase: "postgres",
      rolesFrom: { container: source.container, user: "postgres", port: 5432 },
    });
    const roles = sent?.params.rolesFrom as { password: string };
    expect(sent?.params.password).not.toBe(roles.password);
    const text = await logOf(ended.id);
    expect(text).toContain("Added the database db copy. The backup is loaded once it has started.");
    expect(text).toContain("into the new database db copy.");
    expect(text).not.toContain(roles.password);
    expect(text).not.toContain(String(sent?.params.password));

    // Its own service in the same environment: same image, own volume, not in other environments.
    const detail = (await owner.get(`/services/${copy}`)).body.service;
    expect(detail).toMatchObject({ kind: "postgres", serverId: server });
    expect(detail.settings.dataVolume).not.toBe(`${source.appName}-data`);
    expect(detail.copies).toEqual([]);
    const created = runner.commandsOf("container.create")[0]?.params;
    expect(created?.env).toMatchObject({ POSTGRES_INITDB_ARGS: "-E UTF8" });
    // It is listed under the new database, not the live one.
    const theirs = (await owner.get(`/services/${copy}/backups`)).body;
    expect(theirs.recentRestores.map((item: { id: string }) => item.id)).toEqual([ended.id]);
    expect(theirs.schedules).toEqual([]);
    expect((await owner.get(`/services/${source.id}/backups`)).body.recentRestores).toEqual([]);
    // The next copy is offered another name.
    expect((await owner.get(`/services/${source.id}/backups`)).body.newDatabaseName).toBe(
      "db copy 2",
    );
  });

  test("a taken name is refused on its field, and nothing is made", async () => {
    const source = await backedUp();
    const refused = await restoreInto(source, "DB");
    expect(refused.status).toBe(409);
    expect(refused.body.error.fields).toEqual({ newName: ACCESS_MESSAGES.nameTaken });
    const blank = await restoreInto(source, "  ");
    expect(blank.status).toBe(400);
    expect(blank.body.error.fields.newName).toBe("Enter a name for the service.");
    const services = await h.test.db.selectFrom("service").select("id").execute();
    expect(services).toHaveLength(1);
    // Without a new name the service's name still has to be typed.
    const over = await owner.post(`/services/${source.id}/restores`, {
      destinationId: source.destinationId,
      key: source.key,
    });
    expect(over.status).toBe(400);
    expect(over.body.error.fields.confirm).toContain("Type the service name, db");
  });

  test("a new database that doesn't start fails the restore with the reason, and stays", async () => {
    const source = await backedUp();
    runner.crash = "FATAL: could not write to the data folder";
    const asked = await restoreInto(source, "db copy");
    const ended = await finished(asked.body.run.id);
    expect(ended.status).toBe("failed");
    expect(ended.error).toMatch(/^db copy didn't start, so the backup wasn't loaded\. /);
    expect(runner.commandsOf("restore.new-database")).toEqual([]);
    const detail = await owner.get(`/services/${asked.body.newService.id}`);
    expect(detail.status).toBe(200);
    expect(runner.data.get(source.container)).toBe("rows since");
  });

  test("a runner from before this says to update it", async () => {
    const source = await backedUp();
    runner.old = true;
    const asked = await restoreInto(source, "db copy");
    const ended = await finished(asked.body.run.id);
    expect(ended.status).toBe("failed");
    expect(ended.error).toContain("runner is older than restoring into a new database");
  });

  test("a libSQL replica's new database is a primary, so nothing reaches the live primary", async () => {
    const source = await backedUp("libsql", {
      nodeRole: "replica",
      primaryUrl: "http://primary:5001",
    });
    const asked = await restoreInto(source, "db copy");
    expect(asked.status).toBe(202);
    const detail = (await owner.get(`/services/${asked.body.newService.id}`)).body.service;
    expect(detail.settings).toMatchObject({ nodeRole: "primary", primaryUrl: null });
    expect((await finished(asked.body.run.id)).status).toBe("succeeded");
    const env = runner.commandsOf("container.create")[0]?.params.env;
    expect(env).toMatchObject({ SQLD_NODE: "primary" });
    expect(env).not.toHaveProperty("SQLD_PRIMARY_URL");
  });

  test("only for databases, and never another service's file", async () => {
    const source = await backedUp();
    const made = await makeService(owner, source.environmentId, {
      kind: "application",
      name: "web",
      serverId: server,
      settings: { image: "nginx:alpine", servicePort: 80 },
    });
    const web = { ...source, id: made.service.id as string };
    const volume = await restoreInto(
      { ...web, key: `${made.service.appName}/daily/2026-12-27T03-00-00.tar.gz` },
      "web copy",
    );
    expect(volume.status).toBe(400);
    expect(volume.body.error.message).toBe(BACKUP_MESSAGES.restoreNewOnlyDatabases);
    expect((await owner.get(`/services/${web.id}/backups`)).body.newDatabaseName).toBeNull();
    const second = await makeService(owner, source.environmentId, {
      kind: "postgres",
      name: "other",
      serverId: server,
    });
    const theirs = await restoreInto({ ...source, id: second.service.id as string }, "stolen");
    expect(theirs.status).toBe(403);
    expect(theirs.body.error.message).toBe(BACKUP_MESSAGES.otherService);
  });

  test("a member needs the right to add services and to deploy, and is given what they made", async () => {
    const source = await backedUp();
    const scope = {
      serviceIds: [source.id],
      projectIds: [source.projectId],
      environmentIds: [source.environmentId],
      serverIds: [server],
      backupDestinationIds: [source.destinationId],
    };
    const may = await addMember(h, owner, "maya@example.com", {
      capabilities: ["services.create", "backups.use-destinations"],
      scope,
    });
    const maynt = await addMember(h, owner, "pat@example.com", {
      capabilities: ["backups.use-destinations"],
      scope,
    });
    const nameFor = async (browser: Browser) =>
      (await browser.get(`/services/${source.id}/backups`)).body.newDatabaseName;
    expect(await nameFor(maynt)).toBeNull();
    const refused = await restoreInto(source, "db copy", maynt);
    expect(refused.status).toBe(403);
    expect(await nameFor(may)).toBe("db copy");
    const asked = await restoreInto(source, "db copy", may);
    expect(asked.status).toBe(202);
    expect((await finished(asked.body.run.id)).status).toBe("succeeded");
    expect((await may.get(`/services/${asked.body.newService.id}`)).status).toBe(200);
    expect((await may.get(`/backup-runs/${asked.body.run.id}/log`)).status).toBe(200);
    // Someone given only the live database sees nothing of the copy.
    expect((await maynt.get(`/services/${asked.body.newService.id}`)).status).toBe(404);
    expect((await maynt.get(`/backup-runs/${asked.body.run.id}`)).status).toBe(404);
  });

  test("while the new database starts, recovery adds no second job for the restore", async () => {
    const source = await backedUp();
    const asked = await restoreInto(source, "db copy");
    // One look: it asks for the deploy and waits.
    expect(await worker.runOnce(["backups.run"])).toBe(true);
    expect((await run(asked.body.run.id)).status).toBe("queued");
    await h.test.db
      .updateTable("backup_run")
      .set({ updated_at: new Date(Date.now() - 5 * 60_000) })
      .execute();
    expect(await recoverRuns(h.services, silentLogger)).toBe(0);
    // Its database deleted meanwhile: the restore ends instead of waiting for ever.
    await h.test.db
      .updateTable("backup_run")
      .set({ source_service_id: null })
      .where("id", "=", asked.body.run.id)
      .execute();
    const ended = await finished(asked.body.run.id);
    expect(ended.status).toBe("failed");
    expect(ended.error).toContain("was deleted, so the backup wasn't loaded");
  });
});
