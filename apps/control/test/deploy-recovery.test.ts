import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { NEARZERO_LABELS, type RouteSpec } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { claimRun } from "../src/backups/runs.ts";
import { answerLooks, watchAnswers } from "../src/deploys/answers.ts";
import { HostnameProviders, type HostnameRoute } from "../src/deploys/hostnames.ts";
import { listenWait } from "../src/deploys/listen-check.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { ServerOps, serverBack } from "../src/service-runtime/server-ops.ts";
import { installFakeCompose } from "./support/fake-compose.ts";
import { type FakeContainer, FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { makeProject, makeService } from "./support/projects.ts";

/**
 * What a deploy leaves behind when something goes wrong around it (spec 63), end to end against
 * the fake runner: a server that drops off for a moment, an address that can't be moved, a volume
 * mounted again while the app builds, and a backup or a restore that has the service to itself.
 */

setDefaultTimeout(60_000);

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;
let hostnames: HostnameRoute[];

const deployWait = { ...listenWait };
const backWait = { ...serverBack };
const looks = [...answerLooks.delaysMs];

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  installFakeCompose(runner);
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  Object.assign(listenWait, { timeoutMs: 1_000, pollMs: 50, settleMs: 200 });
  // Looks after a deploy are asked for by the tests themselves.
  answerLooks.delaysMs = [];
});

afterAll(async () => {
  Object.assign(listenWait, deployWait);
  Object.assign(serverBack, backWait);
  answerLooks.delaysMs = looks;
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, backup_run, router_route, project cascade`.execute(h.test.db);
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.crashing.clear();
  runner.commands.length = 0;
  runner.listeningAnswer = null;
  Object.assign(serverBack, backWait);
  const route = (host: string, port = 3000): HostnameRoute => ({
    host,
    path: "/",
    port,
    https: false,
  });
  hostnames = [route("a.example.test"), route("b.example.test")];
  h.services.hostnameProviders = new HostnameProviders();
  h.services.hostnameProviders.register("test", async () => ({
    routes: hostnames.map((item) => ({ ...item })),
    notes: [],
  }));
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

afterEach(() => {
  runner.extraHandlers.clear();
  installFakeCompose(runner);
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function app(settings: Record<string, unknown> = {}) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { image: "node:24-alpine", ...settings },
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, appName: created.service.appName as string };
}

async function database() {
  const { environments } = await makeProject(owner, "Data");
  const created = await makeService(owner, environments.development as string, {
    kind: "postgres",
    name: "db",
    settings: { password: "pg-pass-6301" },
  });
  return created.service.id as string;
}

async function stack(content: string) {
  const { environments } = await makeProject(owner, "Stacks");
  const created = await makeService(owner, environments.development as string, {
    kind: "compose",
    name: "tools",
    settings: { format: "compose", composeFile: content },
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return { id, appName: created.service.appName as string };
}

async function deploy(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  await runJobs();
  return deployment(reply.body.deployment.id);
}

async function deployment(id: string) {
  return (await owner.get(`/deployments/${id}`)).body.deployment as {
    id: string;
    status: string;
    error: string | null;
  };
}

const logOf = async (id: string) => (await owner.get(`/deployments/${id}/log`)).body.text as string;

const running = (serviceId: string) =>
  runner.serviceContainers(serviceId).filter((item) => item.state === "running");

const routeOf = (host: string) =>
  ([...runner.routes.values()] as RouteSpec[]).find((route) => route.hostnames.includes(host));

/** The server drops off right after its first answer to `kind` that `when` picks, for `ms`. */
function dropAfter(kind: string, ms: number, when: (item: FakeContainer) => boolean) {
  let dropped = false;
  runner.extraHandlers.set(kind, async (params) => {
    const item = runner.containers.get(String(params.id));
    if (!dropped && item && when(item)) {
      dropped = true;
      setTimeout(() => {
        runner.disconnect();
        setTimeout(() => void runner.reconnect(), ms);
      }, 0);
    }
    return runner.answer(kind, params);
  });
  return () => dropped;
}

/** A run that has the service to itself, as a restore or a backup that stops it is. */
async function heldBy(serviceId: string, operation: "restore" | "backup", status = "running") {
  const service = await h.test.db
    .selectFrom("service")
    .select(["workspace_id", "app_name"])
    .where("id", "=", serviceId)
    .executeTakeFirstOrThrow();
  const row = await h.test.db
    .insertInto("backup_run")
    .values({
      workspace_id: service.workspace_id,
      service_id: serviceId,
      operation,
      kind: "volume",
      service_kind: "application",
      service_name: "web",
      app_name: service.app_name,
      project_name: "Shop",
      environment_name: "development",
      destination_name: "Offsite",
      volume_name: "data",
      exclusive: true,
      status,
      trigger: "manual",
    } as never)
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

describe("a server that drops off for a moment (spec 63.1)", () => {
  test("while the new version of a database starts: the deploy goes on once it is back", async () => {
    const id = await database();
    const first = await deploy(id);
    expect(first.status).toBe("active");
    const dropped = dropAfter(
      "container.inspect",
      1_600,
      (item) => item.labels[NEARZERO_LABELS.deployment] !== first.id,
    );
    const second = await deploy(id);
    expect(dropped()).toBe(true);
    expect(second.status).toBe("active");
    // One database on its data, and it is the new one.
    expect(running(id).map((item) => item.labels[NEARZERO_LABELS.deployment])).toEqual([second.id]);
  });

  test("and the new version turns out to have failed: the one before runs again, alone", async () => {
    const id = await database();
    const first = await deploy(id);
    const isNew = (item: FakeContainer) => item.labels[NEARZERO_LABELS.deployment] !== first.id;
    dropAfter("container.inspect", 1_600, (item) => {
      if (!isNew(item)) return false;
      // It stops while the server is away.
      setTimeout(() => Object.assign(item, { state: "exited", exitCode: 1 }), 300);
      return true;
    });
    const second = await deploy(id);
    expect(second.status).toBe("failed");
    expect(second.error).toContain("exited with code 1");
    expect(running(id).map((item) => item.labels[NEARZERO_LABELS.deployment])).toEqual([first.id]);
    expect(await logOf(second.id)).toContain("The previous version was started again.");
  });

  test("a server that stays away isn't waited for without end", async () => {
    serverBack.waitMs = 700;
    const id = await database();
    const first = await deploy(id);
    dropAfter(
      "container.inspect",
      5_000,
      (item) => item.labels[NEARZERO_LABELS.deployment] !== first.id,
    );
    const second = await deploy(id);
    expect(second.status).toBe("failed");
    expect(h.services.runners.isOnline("host")).toBe(false);
    while (!h.services.runners.isOnline("host")) await Bun.sleep(100);
    // What it left running is removed before the service starts again: never two on one volume.
    expect(running(id)).toHaveLength(1);
    const started = await owner.post(`/services/${id}/start`, {});
    expect(started.status).toBe(200);
    expect(running(id).map((item) => item.labels[NEARZERO_LABELS.deployment])).toEqual([first.id]);
    expect(runner.serviceContainers(id)).toHaveLength(1);
  });

  test("only work that is half done waits, and once", async () => {
    serverBack.waitMs = 600;
    const { id } = await app();
    const ops = new ServerOps(h.services, "host", new AbortController().signal);
    const putBack = ops.uncancellable();
    runner.disconnect();
    const timed = async (work: Promise<unknown>) => {
      const begun = Date.now();
      const failed = await work.then(
        () => false,
        () => true,
      );
      return { failed, ms: Date.now() - begun };
    };
    // A first command says at once that the server isn't there.
    const plain = await timed(ops.serviceContainers(id));
    expect(plain.failed).toBe(true);
    expect(plain.ms).toBeLessThan(300);
    const waited = await timed(putBack.serviceContainers(id));
    expect(waited.failed).toBe(true);
    expect(waited.ms).toBeGreaterThan(500);
    expect((await timed(putBack.serviceContainers(id))).ms).toBeLessThan(300);
    setTimeout(() => void runner.reconnect(), 200);
    expect((await timed(ops.patient().serviceContainers(id))).failed).toBe(false);
    // Back again, the next time it drops off is waited for anew.
    expect((await timed(putBack.serviceContainers(id))).failed).toBe(false);
    runner.disconnect();
    setTimeout(() => void runner.reconnect(), 200);
    expect((await timed(putBack.serviceContainers(id))).failed).toBe(false);
  });
});

describe("traffic switched half way (spec 63.1)", () => {
  /** The router takes this many writes, then refuses one. */
  function refuseWrite(after: number) {
    let writes = 0;
    runner.extraHandlers.set("router.write", async (params) => {
      if (writes++ === after) {
        throw Object.assign(new Error("the router's folder is full"), { code: "failed" });
      }
      for (const route of params.routes as RouteSpec[]) runner.routes.set(route.key, route);
      return {};
    });
  }

  test("an app's addresses all go back to the version before", async () => {
    const { id } = await app();
    const first = await deploy(id);
    expect(first.status).toBe("active");
    const before = [routeOf("a.example.test"), routeOf("b.example.test")];
    expect(before.every((route) => route !== undefined)).toBe(true);
    refuseWrite(1);
    const second = await deploy(id);
    expect(second.status).toBe("failed");
    expect(second.error).toContain("Traffic couldn't be switched");
    expect([routeOf("a.example.test"), routeOf("b.example.test")]).toEqual(before);
    const [alive] = running(id);
    expect(alive?.labels[NEARZERO_LABELS.deployment]).toBe(first.id);
    expect(before[0]?.upstream.host).toBe(alive?.name as string);
  });

  test("one given during the switch goes to the version before, and away without one", async () => {
    const { id } = await app();
    const first = await deploy(id);
    const old = routeOf("a.example.test")?.upstream;
    hostnames.unshift({ host: "0.example.test", path: "/", port: 3000, https: false });
    refuseWrite(1);
    expect((await deploy(id)).status).toBe("failed");
    expect(routeOf("0.example.test")?.upstream).toEqual(old as RouteSpec["upstream"]);
    expect(running(id)[0]?.labels[NEARZERO_LABELS.deployment]).toBe(first.id);

    const fresh = await app();
    hostnames = hostnames.map((item) => ({ ...item, host: `new-${item.host}` }));
    refuseWrite(1);
    expect((await deploy(fresh.id)).status).toBe("failed");
    expect(routeOf("new-0.example.test")).toBeUndefined();
    expect(running(fresh.id)).toEqual([]);
  });

  test("an address it no longer has can't undo the switch", async () => {
    const { id } = await app();
    await deploy(id);
    hostnames.pop();
    runner.extraHandlers.set("router.remove", async () => {
      throw Object.assign(new Error("the router's folder is full"), { code: "failed" });
    });
    const second = await deploy(id);
    expect(second.status).toBe("active");
    expect(await logOf(second.id)).toContain(
      "the address b.example.test, which it no longer has, couldn't be removed",
    );
  });

  test("a stack's addresses go back too", async () => {
    const made = await stack("services:\n  web:\n    image: nginx:1.27\n");
    hostnames = [
      { host: "a.example.test", path: "/", port: 80, https: false, composeService: "web" },
      { host: "b.example.test", path: "/", port: 80, https: false, composeService: "web" },
    ];
    expect((await deploy(made.id)).status).toBe("active");
    hostnames = hostnames.map((item) => ({ ...item, port: 8080 }));
    refuseWrite(1);
    expect((await deploy(made.id)).status).toBe("failed");
    expect(routeOf("a.example.test")?.upstream.port).toBe(80);
    expect(routeOf("b.example.test")?.upstream.port).toBe(80);
  });
});

describe("a volume to delete that changed while the app was built (spec 63.1)", () => {
  const mount = (name: string, containerPath: string) => ({
    type: "volume",
    name,
    containerPath,
  });

  async function withVolumes() {
    const made = await app();
    const saved = await owner.put(`/services/${made.id}/mounts`, {
      mounts: [mount("data", "/data"), mount("cache", "/cache")],
    });
    expect(saved.status).toBe(200);
    expect((await deploy(made.id)).status).toBe("active");
    return made;
  }

  /** What the person does while the new version starts. */
  function meanwhile(act: () => Promise<void>) {
    let done = false;
    runner.extraHandlers.set("container.listening", async () => {
      if (!done) {
        done = true;
        await act();
      }
      return { readable: true, via: "namespace", sockets: [{ port: 3000, address: "0.0.0.0" }] };
    });
  }

  const pending = async (id: string) =>
    (
      (
        await h.test.db
          .selectFrom("service")
          .select("settings")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).settings as { pendingVolumeRemovals?: string[] }
    ).pendingVolumeRemovals;

  test("one mounted again keeps its data", async () => {
    const { id, appName } = await withVolumes();
    await owner.put(`/services/${id}/mounts`, {
      mounts: [mount("cache", "/cache")],
      deleteVolumeData: ["data"],
    });
    expect(await pending(id)).toEqual([`${appName}-data`]);
    meanwhile(async () => {
      const again = await owner.put(`/services/${id}/mounts`, {
        mounts: [mount("data", "/data"), mount("cache", "/cache")],
      });
      expect(again.status).toBe(200);
    });
    const second = await deploy(id);
    expect(second.status).toBe("active");
    expect(runner.volumes.has(`${appName}-data`)).toBe(true);
    expect(await logOf(second.id)).toContain(
      `The volume ${appName}-data is mounted again, so its data was kept.`,
    );
    expect(await pending(id)).toBeUndefined();
  });

  test("one removed meanwhile waits for the next deploy", async () => {
    const { id, appName } = await withVolumes();
    await owner.put(`/services/${id}/mounts`, {
      mounts: [mount("cache", "/cache")],
      deleteVolumeData: ["data"],
    });
    meanwhile(async () => {
      await owner.put(`/services/${id}/mounts`, { mounts: [], deleteVolumeData: ["cache"] });
    });
    expect((await deploy(id)).status).toBe("active");
    expect(runner.volumes.has(`${appName}-data`)).toBe(false);
    // The version now live still mounts it.
    expect(runner.volumes.has(`${appName}-cache`)).toBe(true);
    expect(await pending(id)).toEqual([`${appName}-cache`]);
    runner.extraHandlers.delete("container.listening");
    expect((await deploy(id)).status).toBe("active");
    expect(runner.volumes.has(`${appName}-cache`)).toBe(false);
    expect(await pending(id)).toBeUndefined();
  });
});

describe("a service a backup or a restore has to itself (spec 63.2)", () => {
  test("Start, Stop and Reload are refused, and a deploy waits until it ends", async () => {
    const { id } = await app();
    expect((await deploy(id)).status).toBe("active");
    const run = await heldBy(id, "restore");
    for (const action of ["stop", "reload"]) {
      const reply = await owner.post(`/services/${id}/${action}`, {});
      expect(reply.status).toBe(409);
      expect(reply.body.error.message).toBe(
        "A backup is being restored into this service. Wait until the restore ends, then try again.",
      );
    }
    expect(running(id)).toHaveLength(1);
    const asked = await owner.post(`/services/${id}/deployments`, {});
    await runJobs();
    const waiting = asked.body.deployment.id as string;
    expect((await deployment(waiting)).status).toBe("queued");
    expect(await logOf(waiting)).toContain(
      "Queued: a backup is being restored into this service. This deploy starts when the restore ends.",
    );
    await h.test.db
      .updateTable("backup_run")
      .set({ status: "succeeded" })
      .where("id", "=", run)
      .execute();
    await h.test.db
      .updateTable("job")
      .set({ run_at: new Date(0) })
      .execute();
    await runJobs();
    expect((await deployment(waiting)).status).toBe("active");
  });

  test("a stack's Stop is refused while a backup has it stopped", async () => {
    const made = await stack("services:\n  web:\n    image: nginx:1.27\n");
    hostnames = [];
    expect((await deploy(made.id)).status).toBe("active");
    await heldBy(made.id, "backup");
    const reply = await owner.post(`/services/${made.id}/stop`, {});
    expect(reply.status).toBe(409);
    expect(reply.body.error.message).toContain("It starts again by itself when the backup ends.");
  });

  test("a restore waits for a deploy that is going, which hands over to it", async () => {
    const { id } = await app();
    expect((await deploy(id)).status).toBe("active");
    const run = await heldBy(id, "restore", "queued");
    let claimed: unknown;
    runner.extraHandlers.set("container.listening", async () => {
      claimed ??= await claimRun(h.test.db, run);
      return { readable: true, via: "namespace", sockets: [{ port: 3000, address: "0.0.0.0" }] };
    });
    const asked = await owner.post(`/services/${id}/deployments`, {});
    // Only the deploy's own job: the run's is what it leaves in the queue.
    await worker.runOnce();
    expect((await deployment(asked.body.deployment.id)).status).toBe("active");
    expect(claimed).toBe("wait");
    const jobs = await h.test.db
      .selectFrom("job")
      .select(["kind", "payload"])
      .where("kind", "=", "backups.run")
      .execute();
    expect(jobs.map((job) => (job.payload as { runId: string }).runId)).toEqual([run]);
  });
});

describe("a stack nobody answers in (spec 63.3)", () => {
  test("says Not answering, not Running, until its service listens where visitors are sent", async () => {
    const made = await stack(
      "services:\n  web:\n    image: nginx:1.27\n  db:\n    image: redis:7\n",
    );
    hostnames = [
      { host: "a.example.test", path: "/", port: 8000, https: false, composeService: "web" },
    ];
    let port = 9000;
    runner.listeningAnswer = (container) => ({
      readable: true,
      via: "namespace",
      sockets:
        container.labels["com.docker.compose.service"] === "web"
          ? [{ port, address: "0.0.0.0" }]
          : [],
    });
    const first = await deploy(made.id);
    expect(first.status).toBe("active");
    expect(await logOf(first.id)).toContain(
      "answers as soon as the app accepts connections on port 8000",
    );
    const service = async () =>
      (await owner.get(`/services/${made.id}`)).body.service as {
        live: string | null;
        unanswered: unknown;
      };
    // Its first minute isn't held against it.
    await runner.sendState();
    await Bun.sleep(20);
    expect((await service()).live).toBe("starting");
    await h.test.db
      .updateTable("deployment")
      .set({
        unanswered: sql<string>`unanswered || jsonb_build_object('since', ${new Date(Date.now() - 120_000).toISOString()}::text)`,
      })
      .where("id", "=", first.id)
      .execute();
    expect(await service()).toMatchObject({
      live: "silent",
      unanswered: { ports: [8000], listening: [9000], inside: [] },
    });
    // Looked at again it still says so: the server's reports leave Compose's labels out.
    await watchAnswers(h.services);
    expect((await service()).live).toBe("silent");
    port = 8000;
    await watchAnswers(h.services);
    expect(await service()).toMatchObject({ live: "up", unanswered: null });
  });
});
