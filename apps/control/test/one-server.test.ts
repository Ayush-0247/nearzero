import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { HOST_NOT_A_DEPLOY_TARGET, reservedPortMessage, SERVICE_KINDS } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, addServer, makeProject, workspaceIdOf } from "./support/projects.ts";

/**
 * One server for everything (spec 58): who can let apps run on the machine Nearzero runs on, what
 * that opens, and that it closes again without touching what already runs there.
 */

setDefaultTimeout(60_000);

let h: Harness;
let worker: JobWorker;
let owner: Browser;

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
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
  await sql`truncate job, deployment, project, server, host_allowed_workspace cascade`.execute(
    h.test.db,
  );
  await FakeRunner.connect(h.test.db, h.services.runners);
  owner = await setUpNamedOwner(h);
});

const turn = (browser: Browser, on: boolean) => browser.put("/host/deploys", { on });

async function hostTarget(browser: Browser) {
  const { targets } = (await browser.get("/servers/targets")).body;
  return targets.find((target: { host: boolean }) => target.host);
}

const SETTINGS: Record<string, Record<string, unknown>> = {
  compose: { format: "compose", composeFile: "services:\n  web:\n    image: nginx:1\n" },
};

const create = (browser: Browser, environmentId: string, kind: string, name = `on-host-${kind}`) =>
  browser.post(`/environments/${environmentId}/services`, {
    kind,
    name,
    serverId: "host",
    settings: SETTINGS[kind] ?? {},
  });

/** A workspace of its own whose admin isn't an instance administrator. */
async function otherTeam() {
  const first = await workspaceIdOf(owner);
  const team = await owner.post("/workspaces", { name: "Team Two" });
  const id = team.body.workspace.id as string;
  await owner.post(`/workspaces/${id}/switch`);
  const admin = await addMember(h, owner, "ann@example.com", { role: "admin" });
  await admin.post(`/workspaces/${id}/switch`);
  await owner.post(`/workspaces/${first}/switch`);
  return { id, first, admin };
}

describe("turning it on (spec 58.1)", () => {
  test("is off on every install, and only an instance administrator can change that", async () => {
    expect(await hostTarget(owner)).toMatchObject({ id: "host", takesServices: false });
    expect((await owner.get("/host")).body.host.takesServices).toBe(false);
    const { admin } = await otherTeam();
    const member = await addMember(h, owner, "mia@example.com", {
      capabilities: ["services.create", "servers.manage"],
      scope: { serverIds: ["host"] },
    });
    for (const person of [admin, member]) {
      const refused = await turn(person, true);
      expect(refused.status).toBe(403);
      expect(refused.body.error.message).toStartWith("Only Nearzero administrators");
    }
    expect(await hostTarget(owner)).toMatchObject({ takesServices: false });
    expect((await owner.put("/host/deploys", {})).status).toBe(400);
    expect((await turn(h.browser(), true)).status).toBe(401);

    const on = await turn(owner, true);
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ on: true, message: "Apps can run on this server now" });
    expect(await hostTarget(owner)).toMatchObject({ readiness: "ready", takesServices: true });
    expect((await owner.get("/host")).body.host.takesServices).toBe(true);
  });

  test("is in the audit log once for each change", async () => {
    await turn(owner, true);
    await turn(owner, true);
    await turn(owner, false);
    const rows = await h.test.db
      .selectFrom("audit_event")
      .select("action")
      .where("action", "like", "host.deploys%")
      .orderBy("id")
      .execute();
    expect(rows.map((row) => row.action)).toEqual(["host.deploys-on", "host.deploys-off"]);
  });

  test("also allows the workspace the administrator is in, and no other", async () => {
    const { id, admin } = await otherTeam();
    await turn(owner, true);
    // Another workspace still isn't allowed there.
    expect(await hostTarget(admin)).toBeUndefined();
    const theirs = await makeProject(admin, "Theirs");
    const refused = await create(admin, theirs.environments.development as string, "redis");
    expect(refused.status).toBe(403);
    await turn(owner, false);
    await owner.post(`/workspaces/${id}/switch`);
    await turn(owner, true);
    expect(await hostTarget(admin)).toMatchObject({ takesServices: true });
    expect((await create(admin, theirs.environments.development as string, "redis")).status).toBe(
      201,
    );
  });
});

describe("while it is on (spec 58.2)", () => {
  test("every kind of service can be made there, by whoever was given the host", async () => {
    await turn(owner, true);
    const { projectId, environments } = await makeProject(owner, "Shop");
    const env = environments.development as string;
    for (const kind of SERVICE_KINDS) {
      const made = await create(owner, env, kind);
      expect([kind, made.status]).toEqual([kind, 201]);
      expect(made.body.service).toMatchObject({ serverId: "host", onHost: true });
    }
    const scope = { projectIds: [projectId], serverIds: ["host"] };
    const given = await addMember(h, owner, "mia@example.com", {
      capabilities: ["services.create"],
      scope,
    });
    expect((await create(given, env, "redis", "hers")).status).toBe(201);
    const serverId = await addServer(h, owner, "prod-1");
    const without = await addMember(h, owner, "sam@example.com", {
      capabilities: ["services.create"],
      scope: { projectIds: [projectId], serverIds: [serverId] },
    });
    expect((await create(without, env, "redis", "his")).status).not.toBe(201);
    expect(await hostTarget(without)).toBeUndefined();
  });

  test("a new environment copies the services on it", async () => {
    await turn(owner, true);
    const { projectId, environments } = await makeProject(owner, "Shop");
    await create(owner, environments.development as string, "redis", "cache");
    const copy = await owner.post(`/projects/${projectId}/environments`, { name: "qa" });
    expect(copy.body).toMatchObject({ copiedServices: 1, notCopied: [] });
    const made = (await owner.get(`/environments/${copy.body.environment.id}/services`)).body;
    expect(made.services).toMatchObject([{ name: "cache", serverId: "host" }]);
  });

  test("an app there deploys, and can't take a port Nearzero uses", async () => {
    await turn(owner, true);
    const { environments } = await makeProject(owner, "Shop");
    const made = await create(owner, environments.development as string, "application", "web");
    const id = made.body.service.id as string;
    await owner.put(`/services/${id}/source`, { type: "image", image: "nginx:1" });
    const deploy = async () => {
      const asked = await owner.post(`/services/${id}/deployments`, {});
      expect(asked.status).toBe(202);
      while (await worker.runOnce()) {}
      return h.test.db
        .selectFrom("deployment")
        .select(["status", "error"])
        .where("id", "=", asked.body.deployment.id)
        .executeTakeFirstOrThrow();
    };
    expect(await deploy()).toEqual({ status: "active", error: null });
    for (const publishedPort of [443, 3000, 3443, 4321]) {
      const refused = await owner.put(`/services/${id}/ports`, {
        ports: [{ containerPort: 80, publishedPort, protocol: "tcp", mode: "host" }],
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toBe(reservedPortMessage(publishedPort));
    }
  });
});

describe("turned off again (spec 58.3)", () => {
  test("nothing new goes there, and what is there still deploys", async () => {
    await turn(owner, true);
    const { projectId, environments } = await makeProject(owner, "Shop");
    const env = environments.development as string;
    const made = await create(owner, env, "application", "web");
    const id = made.body.service.id as string;
    await owner.put(`/services/${id}/source`, { type: "image", image: "nginx:1" });
    await turn(owner, false);
    const refused = await create(owner, env, "redis");
    expect(refused.status).toBe(400);
    expect(refused.body.error.fields).toEqual({ serverId: HOST_NOT_A_DEPLOY_TARGET });
    const copy = await owner.post(`/projects/${projectId}/environments`, { name: "qa" });
    expect(copy.body).toMatchObject({ copiedServices: 0, notCopied: [{ name: "web" }] });
    const asked = await owner.post(`/services/${id}/deployments`, {});
    expect(asked.status).toBe(202);
    while (await worker.runOnce()) {}
    expect((await owner.get(`/services/${id}`)).body.service.status).toBe("running");
  });
});
