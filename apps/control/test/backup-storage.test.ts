import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  AUDIT_COPY_MESSAGES,
  BACKUP_MESSAGES,
  DESTINATION_MESSAGES,
  destinationNotPublicMessage,
} from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { destinationWords, wordsRedactor } from "../src/access/redact.ts";
import { setResolver } from "../src/backups/addresses.ts";
import { registerDestinationObjects } from "../src/backups/destinations.ts";
import { oldRunnerMessage } from "../src/backups/places.ts";
import { pruneRuns } from "../src/backups/runs.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { generateKeyPair } from "../src/ssh-keys/format.ts";
import { BackupRunner, HOST_KEY, hostKeyOf } from "./support/backup-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  personIdOf,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, giveAccess, makeProject, makeService } from "./support/projects.ts";

/**
 * Backups to Azure Blob Storage and SFTP servers, one schedule to several destinations, and
 * backups without a schedule (spec 59), end to end against a fake runner that reads every command
 * through the real runner's own schemas.
 */

setDefaultTimeout(60_000);

const PASSWORD = "sftp p4ssword do-not-show";
const ACCOUNT_KEY = "QUNDT1VOVC1LRVktRE8tTk9ULVNIT1c=";
const OLD_RUNNER = oldRunnerMessage("backups to this kind of storage");

const SFTP = {
  name: "Office server",
  provider: "sftp",
  host: "Backup.Example.com",
  port: "2222",
  user: "maya",
  folder: "/srv/backups/",
  password: PASSWORD,
  hostKey: HOST_KEY,
};
const AZURE = {
  name: "Azure",
  provider: "azure-blob",
  account: "acmebackups",
  container: "nightly",
  accountKey: ACCOUNT_KEY,
};
const S3 = {
  name: "Offsite",
  provider: "minio",
  endpoint: "http://minio.internal:9000",
  bucket: "acme-backups",
  region: "us-east-1",
  accessKeyId: "AKIA-TEST",
  secretAccessKey: "secret-KEY-do-not-show",
};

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

async function runJobs(): Promise<void> {
  while (await worker.runOnce());
}

async function add(values: Record<string, unknown>, browser = owner) {
  const reply = await browser.post("/backup-destinations", values);
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.destination;
}

async function database(name = "db", kind = "postgres") {
  const { environments, projectId } = await makeProject(owner, `Shop ${name}`);
  const environmentId = environments.development as string;
  const { service } = await makeService(owner, environmentId, { kind, name });
  runner.addContainer(service.id as string);
  return {
    ...(service as { id: string; appName: string; name: string }),
    projectId,
    environmentId,
  };
}

async function schedule(serviceId: string, body: Record<string, unknown>, browser = owner) {
  return browser.post(`/services/${serviceId}/backup-schedules`, {
    folder: "daily",
    cron: "0 3 * * *",
    keep: null,
    testWeekly: false,
    ...body,
  });
}

const now = (serviceId: string, body: Record<string, unknown>, browser = owner) =>
  browser.post(`/services/${serviceId}/backup-now`, body);
const run = async (id: string) => (await owner.get(`/backup-runs/${id}`)).body.run;
const logOf = async (id: string) => (await owner.get(`/backup-runs/${id}/log`)).body.text as string;
const lastSent = (kind: string) =>
  runner.commandsOf(kind).at(-1)?.params.destination as Record<string, unknown>;
const sealedRows = () =>
  h.test.db.selectFrom("backup_destination").selectAll().orderBy("name").execute();
async function audits() {
  const rows = await h.test.db.selectFrom("audit_event").select(["action", "details"]).execute();
  return rows.map((row) => `${row.action} ${JSON.stringify(row.details)}`).join("\n");
}

describe("Azure Blob Storage (spec 59.3)", () => {
  test("is saved by its account and container, and its key is never shown", async () => {
    const added = await add(AZURE);
    expect(added).toMatchObject({
      kind: "azure",
      providerLabel: "Azure Blob Storage",
      bucket: "nightly",
      endpoint: "https://acmebackups.blob.core.windows.net",
      azure: { account: "acmebackups", container: "nightly" },
      sftp: null,
    });
    const tested = await owner.post(`/backup-destinations/${added.id}/test`, {});
    expect(tested.body).toMatchObject({
      ok: true,
      message: "Connected. Nearzero can list nightly.",
    });
    expect(lastSent("backup.test")).toEqual({
      provider: "azure-blob",
      account: "acmebackups",
      container: "nightly",
      accountKey: ACCOUNT_KEY,
    });
    const renamed = await owner.patch(`/backup-destinations/${added.id}`, {
      container: "weekly",
      accountKey: "",
    });
    expect(renamed.body.destination.azure).toEqual({ account: "acmebackups", container: "weekly" });
    await owner.post(`/backup-destinations/${added.id}/test`, {});
    expect(lastSent("backup.test")).toMatchObject({ container: "weekly", accountKey: ACCOUNT_KEY });
    const shown = JSON.stringify([added, renamed.body, tested.body, await audits()]);
    expect(shown).not.toContain(ACCOUNT_KEY);
    expect(shown).toContain('\\"account\\":\\"acmebackups\\"');
    expect((await sealedRows())[0]?.keys_sealed).not.toContain(ACCOUNT_KEY);
  });

  test("each wrong field says what it should be", async () => {
    const wrong = await owner.post("/backup-destinations", {
      ...AZURE,
      account: "Acme-Backups",
      container: "a",
      accountKey: "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=abc==",
    });
    expect(wrong.status).toBe(400);
    expect(Object.keys(wrong.body.error.fields).sort()).toEqual([
      "account",
      "accountKey",
      "container",
    ]);
    expect(wrong.body.error.fields.accountKey).toContain("whole connection string");
    const blank = await owner.post("/backup-destinations", { ...AZURE, accountKey: "" });
    expect(blank.body.error.fields.accountKey).toBe("Paste the account key.");
  });

  test("a store that refuses says so in the words of its kind", async () => {
    runner.testFails = true;
    const { name: _name, ...typed } = AZURE;
    const failed = await owner.post("/backup-destinations/test", typed);
    expect(failed.body).toMatchObject({
      ok: false,
      message: DESTINATION_MESSAGES.testFailedAzure,
      detail: "The store refused the listing (rclone exit code 1).",
    });
  });
});

describe("SFTP servers (spec 59.4)", () => {
  test("the server's own key is read and shown before anything is sent to it", async () => {
    const read = await owner.post("/backup-destinations/host-key", {
      host: "Backup.Example.com",
      port: 2222,
    });
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ hostKey: HOST_KEY, view: { type: "ED25519" } });
    expect(read.body.view.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(runner.commandsOf("backup.host-key").at(-1)?.params).toEqual({
      host: "backup.example.com",
      port: 2222,
      address: null,
      timeoutSeconds: 10,
    });
    runner.hostKeyFails = "The server refused the connection. Check the address and port.";
    const failed = await owner.post("/backup-destinations/host-key", { host: "a.example.com" });
    expect(failed.status).toBe(400);
    expect(failed.body.error.fields.host).toBe(runner.hostKeyFails);

    const { hostKey: _unchecked, ...unread } = SFTP;
    for (const path of ["/backup-destinations", "/backup-destinations/test"]) {
      const refused = await owner.post(path, unread);
      expect(refused.status).toBe(400);
      expect(refused.body.error.fields.hostKey).toBe(DESTINATION_MESSAGES.hostKeyFirst);
    }
    // One whose body is another type's key than its name says would be a check of nothing.
    const mixed = await owner.post("/backup-destinations", {
      ...SFTP,
      hostKey: HOST_KEY.replace("ssh-ed25519", "ssh-rsa"),
    });
    expect(mixed.body.error.fields.hostKey).toBe(DESTINATION_MESSAGES.hostKeyFirst);
    expect(runner.commandsOf("backup.test")).toHaveLength(0);
  });

  test("is saved with its key, and every connection carries it", async () => {
    const added = await add(SFTP);
    expect(added).toMatchObject({
      kind: "sftp",
      providerLabel: "SFTP server",
      bucket: "/srv/backups",
      azure: null,
      sftp: {
        host: "backup.example.com",
        port: 2222,
        user: "maya",
        folder: "/srv/backups",
        signIn: "password",
        hostKey: { type: "ED25519" },
      },
    });
    const tested = await owner.post(`/backup-destinations/${added.id}/test`, {});
    expect(tested.body).toMatchObject({
      ok: true,
      message: "Connected. Nearzero can write to /srv/backups.",
    });
    expect(lastSent("backup.test")).toEqual({
      provider: "sftp",
      host: "backup.example.com",
      port: 2222,
      user: "maya",
      folder: "/srv/backups",
      password: PASSWORD,
      privateKey: null,
      hostKey: HOST_KEY,
    });
    const list = await owner.get("/backup-destinations");
    expect(JSON.stringify([list.body, tested.body, await audits()])).not.toContain(PASSWORD);
    expect(await audits()).toContain('"server":"backup.example.com:2222"');
    expect((await sealedRows())[0]?.keys_sealed).not.toContain(PASSWORD);
  });

  test("a saved password never follows the destination to another server", async () => {
    const added = await add(SFTP);
    const path = `/backup-destinations/${added.id}`;
    // The folder and the user can change with the password left blank.
    const same = await owner.patch(path, { folder: "/srv/other", user: "backup", password: "" });
    expect(same.body.destination.sftp).toMatchObject({ folder: "/srv/other", user: "backup" });

    const { name: _name, ...typed } = SFTP;
    const elsewhere = { host: "evil.example.com", hostKey: hostKeyOf(9), password: "" };
    for (const change of [{ host: "evil.example.com" }, { port: 22 }]) {
      const unread = await owner.patch(path, change);
      expect(unread.body.error.fields.hostKey).toBe(DESTINATION_MESSAGES.hostKeyFirst);
    }
    for (const reply of [
      await owner.patch(path, elsewhere),
      // The same address with another key: it may be another server.
      await owner.patch(path, { hostKey: hostKeyOf(9) }),
      await owner.post("/backup-destinations/test", {
        ...typed,
        ...elsewhere,
        destinationId: added.id,
      }),
    ]) {
      expect(reply.status).toBe(400);
      expect(reply.body.error.fields.password).toBe(DESTINATION_MESSAGES.passwordAgain);
    }
    expect(runner.commandsOf("backup.test")).toHaveLength(0);

    const moved = await owner.patch(path, { ...elsewhere, password: "a new one" });
    expect(moved.status).toBe(200);
    expect(moved.body.destination.sftp.host).toBe("evil.example.com");
    await owner.post(`${path}/test`, {});
    expect(lastSent("backup.test")).toMatchObject({
      host: "evil.example.com",
      hostKey: hostKeyOf(9),
      password: "a new one",
      user: "backup",
    });
  });

  test("a private key instead of a password: typing one replaces the other", async () => {
    const { privateKey } = await generateKeyPair("ed25519");
    const both = await owner.post("/backup-destinations", { ...SFTP, privateKey });
    expect(both.body.error.fields.password).toBe("Use a password or a private key, not both.");
    const none = await owner.post("/backup-destinations", { ...SFTP, password: "" });
    expect(none.body.error.fields.password).toBe(DESTINATION_MESSAGES.passwordOrKey);
    const nonsense = await owner.post("/backup-destinations", {
      ...SFTP,
      password: "",
      privateKey: "not a key",
    });
    expect(nonsense.status).toBe(400);
    expect(nonsense.body.error.fields.privateKey).toBeTruthy();

    const added = await add({ ...SFTP, password: "", privateKey });
    expect(added.sftp.signIn).toBe("key");
    await owner.post(`/backup-destinations/${added.id}/test`, {});
    expect(lastSent("backup.test")).toMatchObject({
      password: null,
      privateKey: privateKey.trim(),
    });
    expect(JSON.stringify([added, await audits()])).not.toContain("PRIVATE KEY");
    const swapped = await owner.patch(`/backup-destinations/${added.id}`, { password: PASSWORD });
    expect(swapped.body.destination.sftp.signIn).toBe("password");
    await owner.post(`/backup-destinations/${added.id}/test`, {});
    expect(lastSent("backup.test")).toMatchObject({ password: PASSWORD, privateKey: null });
  });

  test("from the Nearzero host for a workspace without a server, public addresses only", async () => {
    const mia = await addMember(h, owner, "mia@example.com");
    const personal = await h.test.db
      .selectFrom("workspace")
      .select("id")
      .where("created_by", "=", await personIdOf(h, "mia@example.com"))
      .executeTakeFirstOrThrow();
    await mia.post(`/workspaces/${personal.id}/switch`, {});
    setResolver(async (host) => (host === "backup.example.com" ? ["93.184.216.34"] : ["10.0.0.5"]));
    try {
      const read = await mia.post("/backup-destinations/host-key", { host: SFTP.host });
      expect(read.status).toBe(200);
      expect(runner.commandsOf("backup.host-key").at(-1)?.params).toMatchObject({
        address: "93.184.216.34",
      });
      const inside = await mia.post("/backup-destinations/host-key", { host: "nas.internal" });
      expect(inside.status).toBe(400);
      expect(inside.body.error.fields.host).toBe(destinationNotPublicMessage("nas.internal"));
      const { name: _name, ...typed } = SFTP;
      expect((await mia.post("/backup-destinations/test", typed)).body.ok).toBe(true);
      expect(runner.commandsOf("backup.test").at(-1)?.params).toMatchObject({
        pinnedHosts: [{ host: "backup.example.com", address: "93.184.216.34" }],
      });
      const refused = await mia.post("/backup-destinations/test", { ...typed, host: "10.1.2.3" });
      expect(refused.body).toMatchObject({
        ok: false,
        detail: destinationNotPublicMessage("10.1.2.3"),
      });
      expect(runner.commandsOf("backup.test")).toHaveLength(1);
    } finally {
      setResolver(null);
    }
  });

  test("reading a server's key and adding one need the right to manage destinations", async () => {
    const member = await addMember(h, owner, "dee@example.com");
    expect((await member.post("/backup-destinations/host-key", { host: SFTP.host })).status).toBe(
      403,
    );
    expect((await member.post("/backup-destinations", SFTP)).status).toBe(403);
    expect(runner.commandsOf("backup.host-key")).toHaveLength(0);
  });
});

describe("a destination's kind", () => {
  test("stays what it is, and another kind's fields are refused (59.2)", async () => {
    const s3 = await add(S3);
    const sftp = await add(SFTP);
    for (const [id, change] of [
      [s3.id, { provider: "sftp" }],
      [s3.id, { provider: "azure-blob", account: "acmebackups" }],
      [s3.id, { host: "backup.example.com" }],
      [sftp.id, { provider: "aws" }],
      [sftp.id, { endpoint: "https://s3.example.com" }],
    ] as const) {
      const refused = await owner.patch(`/backup-destinations/${id}`, change);
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toBe(DESTINATION_MESSAGES.kindStays);
    }
    const { name: _name, ...typed } = AZURE;
    const tested = await owner.post("/backup-destinations/test", {
      ...typed,
      destinationId: s3.id,
    });
    expect(tested.body.error.fields.provider).toBe(DESTINATION_MESSAGES.kindStays);
    // From one S3-compatible store to another is no change of kind.
    const moved = await owner.patch(`/backup-destinations/${s3.id}`, {
      provider: "backblaze-b2",
      endpoint: "https://s3.us-west-004.backblazeb2.com",
      region: "us-west-004",
    });
    expect(moved.body.destination).toMatchObject({ kind: "s3", providerLabel: "Backblaze B2" });
  });

  test("copies of the audit log go to S3-compatible ones only", async () => {
    const sftp = await add(SFTP);
    const before = await owner.get("/audit-copies");
    expect(before.body.destinations).toEqual([]);
    const refused = await owner.post("/audit-copies", {
      kind: "storage",
      name: "Copy",
      destinationId: sftp.id,
      folder: "audit",
    });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain(AUDIT_COPY_MESSAGES.s3Only);
    const s3 = await add(S3);
    const after = await owner.get("/audit-copies");
    expect(after.body.destinations.map((item: { id: string }) => item.id)).toEqual([s3.id]);
  });
});

describe("backups to every kind", () => {
  test("run, are listed, pruned, tested and restored, and no secret reaches a log", async () => {
    const { privateKey } = await generateKeyPair("ed25519");
    const keyed = { ...SFTP, name: "Keyed", folder: "/keyed", password: "", privateKey };
    for (const [values, root, place] of [
      [AZURE, "nightly", "the container nightly"],
      [SFTP, "/srv/backups", "the folder /srv/backups"],
      [keyed, "/keyed", "the folder /keyed"],
    ] as const) {
      const destination = await add(values);
      const db = await database(`db-${values.name.split(" ")[0]?.toLowerCase()}`);
      const container = [...runner.containers.values()].at(-1)?.id as string;
      runner.data.set(container, "rows");
      const made = await schedule(db.id, { destinationId: destination.id, keep: 1 });
      expect(made.status).toBe(201);
      const ids: string[] = [];
      for (let time = 0; time < 2; time++) {
        const started = await owner.post(`/backup-schedules/${made.body.schedule.id}/run`, {});
        await runJobs();
        ids.push(started.body.run.id);
        expect(await run(started.body.run.id)).toMatchObject({ status: "succeeded", error: null });
        // Files are named by the second.
        await Bun.sleep(1100);
      }
      expect(runner.bucket(root).size).toBe(1);
      const log = await logOf(ids[1] as string);
      expect(log).toContain(place);
      expect(log).toContain("deleted 1 older backup");
      expect(log).toContain("Uploaded with key");
      for (const secret of [ACCOUNT_KEY, PASSWORD, "PRIVATE KEY", privateKey.split("\n")[1]]) {
        expect(log).not.toContain(secret as string);
      }

      const files = await owner.get(
        `/services/${db.id}/backup-files?destinationId=${destination.id}&folder=daily`,
      );
      expect(files.body.files).toHaveLength(1);
      runner.data.set(container, "lost");
      const restored = await owner.post(`/services/${db.id}/restores`, {
        destinationId: destination.id,
        key: files.body.files[0].key,
        confirm: db.name,
      });
      expect(restored.status).toBe(202);
      await runJobs();
      expect((await run(restored.body.run.id)).status).toBe("succeeded");
      expect(runner.data.get(container)).toBe("rows");
      const tested = await owner.post(`/backup-schedules/${made.body.schedule.id}/test`, {});
      expect(tested.status).toBe(202);
      await runJobs();
      expect((await run(tested.body.run.id)).status).toBe("succeeded");
    }
  });

  test("what an interrupted upload left is cleared, and nothing else is", async () => {
    const destination = await add(SFTP);
    const db = await database();
    const folder = `${db.appName}/daily/`;
    const files = runner.bucket("/srv/backups");
    const put = (name: string, modifiedAt: string) =>
      files.set(`${folder}${name}`, { size: 5, modifiedAt, content: "" });
    const long = "2026-01-01T00:00:00.000Z";
    put("2026-01-01T00-00-00.sql.gz.partial", long);
    put("2026-01-02T00-00-00.sql.gz.ligibaz4.partial", long);
    put("2026-01-03T00-00-00.sql.gz", long);
    put("notes.txt.partial", long);
    put("2026-12-28T00-00-00.sql.gz.partial", new Date().toISOString());
    const made = await schedule(db.id, { destinationId: destination.id, keep: 3 });
    const started = await owner.post(`/backup-schedules/${made.body.schedule.id}/run`, {});
    await runJobs();
    expect((await run(started.body.run.id)).status).toBe("succeeded");
    expect(await logOf(started.body.run.id)).toContain(
      "Deleted 2 unfinished uploads left by an interrupted backup.",
    );
    const left = [...files.keys()].map((key) => key.slice(folder.length)).sort();
    expect(left).toHaveLength(4);
    expect(left).toEqual(
      expect.arrayContaining([
        "2026-01-03T00-00-00.sql.gz",
        "notes.txt.partial",
        "2026-12-28T00-00-00.sql.gz.partial",
      ]),
    );
    // One still being written is never offered for a restore.
    const listed = await owner.get(
      `/services/${db.id}/backup-files?destinationId=${destination.id}&folder=daily`,
    );
    expect(listed.body.files.map((file: { name: string }) => file.name)).not.toContain(
      "2026-12-28T00-00-00.sql.gz.partial",
    );
  });

  test("a server whose runner is older says to update it, everywhere", async () => {
    const destination = await add(SFTP);
    const db = await database();
    const made = await schedule(db.id, { destinationId: destination.id });
    runner.old = true;
    const read = await owner.post("/backup-destinations/host-key", { host: SFTP.host });
    expect([read.status, read.body.error.message]).toEqual([409, OLD_RUNNER]);
    const tested = await owner.post(`/backup-destinations/${destination.id}/test`, {});
    expect(tested.body).toMatchObject({ ok: false, detail: OLD_RUNNER });
    const files = await owner.get(
      `/services/${db.id}/backup-files?destinationId=${destination.id}&folder=daily`,
    );
    expect([files.status, files.body.error.message]).toEqual([409, OLD_RUNNER]);
    const started = await owner.post(`/backup-schedules/${made.body.schedule.id}/run`, {});
    await runJobs();
    expect(await run(started.body.run.id)).toMatchObject({ status: "failed", error: OLD_RUNNER });
    // An S3 store needs nothing new.
    const s3 = await add(S3);
    expect((await owner.post(`/backup-destinations/${s3.id}/test`, {})).body.ok).toBe(true);
  });
});

describe("one schedule to several destinations (spec 59.5)", () => {
  test("each gets its own, with the same settings", async () => {
    const ids = [(await add(S3)).id, (await add(SFTP)).id, (await add(AZURE)).id];
    const db = await database();
    const made = await schedule(db.id, { destinationIds: [...ids, ids[0]], keep: 5 });
    expect(made.status).toBe(201);
    expect(made.body.message).toBe("3 backup schedules added");
    expect(
      made.body.schedules.map((item: { destination: { id: string } }) => item.destination.id),
    ).toEqual(ids);
    expect(made.body.schedules.every((item: { keep: number }) => item.keep === 5)).toBe(true);
    const one = await schedule(db.id, { destinationIds: [ids[0]], folder: "weekly" });
    expect(one.body.message).toBe(BACKUP_MESSAGES.scheduleAdded);
    expect(one.body.schedule.id).toBe(one.body.schedules[0].id);
    const panel = await owner.get(`/services/${db.id}/backups`);
    expect(panel.body.schedules).toHaveLength(4);
    expect(panel.body.destinations.map((item: { kind: string }) => item.kind).sort()).toEqual([
      "azure",
      "s3",
      "sftp",
    ]);
  });

  test("all are added, or none", async () => {
    const s3 = await add(S3);
    const sftp = await add(SFTP);
    const db = await database();
    expect((await schedule(db.id, { destinationId: sftp.id })).status).toBe(201);
    const taken = await schedule(db.id, { destinationIds: [s3.id, sftp.id] });
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toBe(`Office server: ${BACKUP_MESSAGES.folderTaken}`);
    const unknown = await schedule(db.id, {
      destinationIds: [s3.id, "11111111-2222-4333-8444-555555555555"],
    });
    expect(unknown.body.error.fields.destinationIds).toBe("Pick a destination from the list.");
    const none = await schedule(db.id, { destinationIds: [] });
    expect(none.body.error.fields.destinationIds).toBe("Pick at least one destination.");
    const panel = await owner.get(`/services/${db.id}/backups`);
    expect(panel.body.schedules).toHaveLength(1);
  });
});

describe("back up now, without a schedule (spec 59.5)", () => {
  test("makes one file in a folder of its own, which no schedule deletes", async () => {
    const destination = await add(S3);
    const db = await database();
    const started = await now(db.id, { destinationId: destination.id });
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({
      message: BACKUP_MESSAGES.onceStarted,
      run: { status: "queued", scheduleId: null, folder: "manual", trigger: "manual" },
    });
    await runJobs();
    expect(await run(started.body.run.id)).toMatchObject({ status: "succeeded", error: null });
    const [key] = [...runner.bucket("acme-backups").keys()];
    expect(key).toMatch(new RegExp(`^${db.appName}/manual/[0-9T-]+\\.sql\\.gz$`));

    // A schedule of the same folder keeps one of its own files, and leaves this one alone.
    const made = await schedule(db.id, {
      destinationId: destination.id,
      folder: "manual",
      keep: 1,
    });
    for (let time = 0; time < 2; time++) {
      await Bun.sleep(1100);
      await owner.post(`/backup-schedules/${made.body.schedule.id}/run`, {});
      await runJobs();
    }
    expect([...runner.bucket("acme-backups").keys()]).toContain(key as string);
    expect(runner.bucket("acme-backups").size).toBe(2);

    const panel = await owner.get(`/services/${db.id}/backups`);
    // The tab lists every backup that can be restored, newest first (66.9): the schedule's last one,
    // whose earlier file is gone, and the one made by hand.
    expect(panel.body.backups.map((item: { id: string }) => item.id)).toEqual([
      panel.body.schedules[0].lastRun.id,
      started.body.run.id,
    ]);
    expect(panel.body.moreBackups).toBe(false);
    expect(panel.body.backups[1]).toMatchObject({
      status: "succeeded",
      scheduleId: null,
      destination: { id: destination.id, name: "Offsite" },
    });
    // The schedule's own runs stay the schedule's.
    expect(panel.body.schedules[0].lastRun.id).not.toBe(started.body.run.id);
    const restored = await owner.post(`/services/${db.id}/restores`, {
      destinationId: destination.id,
      key,
      confirm: db.name,
    });
    expect(restored.status).toBe(202);
    await runJobs();
    expect((await run(restored.body.run.id)).status).toBe("succeeded");
    expect(await audits()).toContain("backup.run-requested");
  });

  test("its record stays as long as its file: it says which database that holds", async () => {
    const destination = await add(S3);
    const db = await database();
    const named = await now(db.id, { destinationId: destination.id, database: "reports" });
    await runJobs();
    const id = named.body.run.id as string;
    const busy = await schedule(db.id, { destinationId: destination.id, folder: "hourly" });
    await sql`
      insert into backup_run (workspace_id, schedule_id, service_id, operation, kind, service_kind,
        service_name, app_name, project_name, environment_name, destination_id, destination_name,
        trigger, status, created_at, finished_at)
      select workspace_id, ${busy.body.schedule.id}, service_id, operation, kind, service_kind,
        service_name, app_name, project_name, environment_name, destination_id, destination_name,
        trigger, 'succeeded', now() + n * interval '1 minute', now()
      from backup_run, generate_series(1, 130) as n where id = ${id}`.execute(h.test.db);
    expect(await pruneRuns(h.test.db)).toBeGreaterThan(0);
    const panel = await owner.get(`/services/${db.id}/backups`);
    // The schedule's runs in this test wrote no file, so there is nothing of theirs to restore.
    expect(panel.body.backups.map((item: { id: string }) => item.id)).toEqual([id]);
    const listed = await owner.get(
      `/services/${db.id}/backup-files?destinationId=${destination.id}&folder=manual`,
    );
    expect(listed.body.files.map((file: { database: string }) => file.database)).toEqual([
      "reports",
    ]);
  });

  test("a click sent twice starts one, and a second waits for the first", async () => {
    const destination = await add(S3);
    const other = await add({ ...S3, name: "Second", bucket: "second" });
    const db = await database();
    const path = `/services/${db.id}/backup-now`;
    const body = { destinationId: destination.id };
    const headers = { "idempotency-key": "11111111-2222-4333-8444-555555555555" };
    const [first, again] = await Promise.all([
      owner.request("POST", path, body, headers),
      owner.request("POST", path, body, headers),
    ]);
    expect([first.status, again.status]).toEqual([202, 202]);
    expect(again.body.run.id).toBe(first.body.run.id);
    const refused = await now(db.id, body);
    expect([refused.status, refused.body.error.message]).toEqual([
      409,
      BACKUP_MESSAGES.onceRunning,
    ]);
    expect((await now(db.id, { destinationId: other.id })).status).toBe(202);
    await runJobs();
    expect((await now(db.id, body)).status).toBe(202);
  });

  test("another database by name, and a volume with its service stopped", async () => {
    const destination = await add(SFTP);
    const db = await database();
    const named = await now(db.id, { destinationId: destination.id, database: "reports" });
    await runJobs();
    expect((await run(named.body.run.id)).status).toBe("succeeded");
    expect(runner.commandsOf("backup.database").at(-1)?.params).toMatchObject({
      database: "reports",
    });
    const mysql = await database("sql", "mysql");
    const system = await now(mysql.id, { destinationId: destination.id, database: "mysql" });
    expect(system.status).toBe(400);

    const { environments } = await makeProject(owner, "Site");
    const created = await makeService(owner, environments.development as string, {
      kind: "application",
      name: "web",
      settings: { image: "nginx:alpine", servicePort: 80 },
    });
    const web = created.service as { id: string; appName: string };
    await owner.put(`/services/${web.id}/mounts`, {
      mounts: [{ type: "volume", name: "files", containerPath: "/files" }],
    });
    const volume = `${web.appName}-files`;
    const container = runner.addContainer(web.id, [{ name: volume, destination: "/files" }]);
    runner.volumeData.set(volume, "photos");
    const noVolume = await now(web.id, { destinationId: destination.id });
    expect(noVolume.status).toBe(400);
    const started = await now(web.id, {
      destinationId: destination.id,
      volume,
      stopService: true,
    });
    expect(started.status).toBe(202);
    await runJobs();
    expect(await run(started.body.run.id)).toMatchObject({ status: "succeeded", error: null });
    expect(runner.commandsOf("backup.volume").at(-1)?.params).toMatchObject({
      volume,
      stop: [container],
    });
  });

  test("a Redis is backed up and restored like the other databases (66.8)", async () => {
    const destination = await add(S3);
    const redis = await database("cache", "redis");
    const started = await now(redis.id, { destinationId: destination.id });
    expect(started.status).toBe(202);
    await runJobs();
    expect(await run(started.body.run.id)).toMatchObject({ status: "succeeded", error: null });
    expect(runner.commandsOf("backup.volume")).toHaveLength(0);
    expect(runner.commandsOf("backup.database").at(-1)?.params).toMatchObject({
      kind: "redis",
      database: null,
      dataVolume: `${redis.appName}-data`,
      archive: false,
    });
    const [key] = [...runner.bucket("acme-backups").keys()];
    expect(key).toMatch(new RegExp(`^${redis.appName}/manual/[0-9T-]+\\.rdb\\.gz$`));
    const restored = await owner.post(`/services/${redis.id}/restores`, {
      destinationId: destination.id,
      key,
      confirm: "cache",
    });
    expect(restored.status).toBe(202);
    await runJobs();
    expect((await run(restored.body.run.id)).status).toBe("succeeded");
    expect(runner.commandsOf("restore.database").at(-1)?.params).toMatchObject({
      kind: "redis",
      key,
      dataVolume: `${redis.appName}-data`,
    });
  });

  test("a destination deleted meanwhile fails the run and says why", async () => {
    const destination = await add(S3);
    const db = await database();
    const started = await now(db.id, { destinationId: destination.id });
    expect((await owner.delete(`/backup-destinations/${destination.id}`)).status).toBe(200);
    await runJobs();
    expect(await run(started.body.run.id)).toMatchObject({
      status: "failed",
      error: "The destination was deleted.",
    });
  });

  test("needs the same rights as adding a schedule", async () => {
    const destination = await add(S3);
    const db = await database();
    const scope = {
      serviceIds: [db.id],
      projectIds: [db.projectId],
      environmentIds: [db.environmentId],
    };
    const body = { destinationId: destination.id };
    const pat = await addMember(h, owner, "pat@example.com", { scope });
    expect((await now(db.id, body, pat)).status).toBe(403);
    const capabilities = ["backups.use-destinations" as const];
    await giveAccess(h, owner, "pat@example.com", { capabilities, scope });
    const notGiven = await now(db.id, body, pat);
    expect(notGiven.body.error.fields.destinationId).toBe("Pick a destination from the list.");
    await giveAccess(h, owner, "pat@example.com", {
      capabilities,
      scope: { ...scope, backupDestinationIds: [destination.id] },
    });
    expect((await now(db.id, body, pat)).status).toBe(202);
    const other = await database("other");
    expect((await now(other.id, body, pat)).status).toBe(404);
  });
});

describe("a destination someone wasn't given", () => {
  test("is never named in a run's log or error, whatever its kind (32.23a)", async () => {
    for (const [endpoint, bucket, said] of [
      [
        "sftp://[2001:db8::7]:22",
        "/srv/backups",
        "2001:db8::7 refused; dial tcp [2001:db8::7]:22; the folder /srv/backups",
      ],
      [
        "sftp://backup.example.com:2222",
        "/srv/backups",
        "Backup.example.com:2222 refused /srv/backups/x.sql.gz",
      ],
      [
        "https://acmebackups.blob.core.windows.net",
        "nightly",
        "https://acmebackups.blob.core.windows.net/nightly, the account acmebackups",
      ],
    ] as const) {
      const words = destinationWords({ name: "Offsite", bucket, endpoint });
      const hidden = wordsRedactor(words, "another destination")(`Offsite: ${said}`);
      expect(hidden).not.toMatch(/offsite|2001:db8|example\.com|acmebackups|nightly|srv/i);
    }
  });
});
