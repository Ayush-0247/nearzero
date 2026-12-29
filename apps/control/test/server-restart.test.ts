import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { NEARZERO_LABELS, SERVER_RESTART_TEXT, type SecurityUpdatesView } from "@nearzero/shared";
import { restartScripts } from "@nearzero/shared/server-scripts";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { requestDeploy, startBuilding } from "../src/deploys/queue.ts";
import { DeferJob } from "../src/jobs/definition.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { createJoinToken, redeemJoinToken } from "../src/runners/credentials.ts";
import { runningContainers } from "../src/runners/ran.ts";
import {
  onServerBack,
  readAnswer,
  restartTimes,
  serverRestartJob,
} from "../src/server-setup/server-restart.ts";
import { stillDown } from "../src/server-setup/server-restart-state.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { type FakeContainer, FakeRunner } from "./support/fake-runner.ts";
import {
  addMemberThroughInvitation,
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
  truncating,
} from "./support/harness.ts";
import { addServer, makeProject, makeService } from "./support/projects.ts";

/**
 * Restarting a server from Nearzero (spec 46.7), against the database and a pretend runner whose
 * server restarts: who may and when it is refused, that it is asked once, that what ran before
 * runs again, and what people read. The scripts run on a real server in e2e/server-setup.
 */

setDefaultTimeout(60_000);

let harness: Harness;
let owner: Browser;
const machines: Machine[] = [];
const usual = { ...restartTimes };

/** A server with its runner: it answers the restart's scripts, and can really restart. */
class Machine {
  boot = 1;
  /** Times it was asked to restart. */
  asked = 0;
  /** What the first script answers instead of its boot. */
  refuses: string[] | null = null;
  constructor(
    readonly id: string,
    readonly runner: FakeRunner,
  ) {
    runner.extraHandlers.set("task.run", async (params, write) => {
      const script = String(params.script);
      if (script === restartScripts.prepare) {
        if (this.refuses) {
          write(`${this.refuses.join("\n")}\n`);
          return { exitCode: 4, timedOut: false };
        }
        write(`::nz::boot boot-${this.boot}\n`);
      } else if (script === restartScripts.restart) {
        this.asked++;
        write("::nz::restarting\n");
      } else if (script === restartScripts.boot) write(`::nz::boot boot-${this.boot}\n`);
      return { exitCode: 0, timedOut: false };
    });
  }

  /** It goes down: every container stops with it. */
  down(): void {
    this.runner.disconnect();
    for (const item of this.runner.containers.values()) item.state = "exited";
    this.boot++;
  }

  /** It is back, with the containers that come back by themselves running. */
  async up(...byThemselves: string[]): Promise<void> {
    for (const item of this.runner.containers.values()) {
      if (byThemselves.includes(item.name)) item.state = "running";
    }
    await this.runner.reconnect();
  }

  container(name: string, labels: Record<string, string>, more: Partial<FakeContainer> = {}) {
    const id = Bun.hash(name).toString(16).padStart(16, "0").repeat(4).slice(0, 64);
    const item: FakeContainer = {
      id,
      name,
      image: `${name}:1`,
      labels,
      env: {},
      state: "running",
      exitCode: 0,
      startedAt: new Date().toISOString(),
      restartCount: 0,
      output: "",
      ports: [],
      files: [],
      createdAt: Date.now(),
      ...more,
    };
    this.runner.containers.set(id, item);
    return item;
  }

  started(): string[] {
    return this.runner
      .commandsOf("container.start")
      .map((command) => this.runner.containers.get(String(command.params.id))?.name ?? "gone");
  }
}

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
}, 60_000);

afterAll(async () => {
  harness?.services.runners.stop();
  await harness?.drop();
});

beforeEach(async () => {
  for (const machine of machines.splice(0)) machine.runner.disconnect();
  await harness.reset();
  await truncating(() =>
    sql`truncate ssh_key, server, runner, server_setup_run, runner_update, server_restart, security_updates, deployment, project, job cascade`.execute(
      harness.test.db,
    ),
  );
  Object.assign(restartTimes, usual, { aloneMs: 0, steadyMs: 0, againMs: [0, 0] });
  owner = await setUpNamedOwner(harness);
}, 30_000);

afterEach(() => {
  setSystemTime();
  Object.assign(restartTimes, usual);
});

async function machineFor(name = "prod-1"): Promise<Machine> {
  const id = await addServer(harness, owner, name);
  const runner = await FakeRunner.connect(harness.test.db, harness.services.runners, id);
  const machine = new Machine(id, runner);
  machines.push(machine);
  return machine;
}

let projects = 0;
async function service(
  machine: Machine,
  name: string,
  values: { kind?: string; settings?: Record<string, unknown> } = {},
): Promise<string> {
  const { environments } = await makeProject(owner, `Shop ${++projects}`);
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name,
    settings: { servicePort: 3000 },
  });
  await harness.test.db
    .updateTable("service")
    .set({
      server_id: machine.id,
      status: "running",
      ...(values.kind ? { kind: values.kind as never } : {}),
      ...(values.settings ? { settings: JSON.stringify(values.settings) as never } : {}),
    })
    .where("id", "=", created.service.id)
    .execute();
  return created.service.id as string;
}

const of = (id: string) => ({ [NEARZERO_LABELS.service]: id });

const press = (machine: Machine, browser = owner) =>
  browser.post(`/servers/${machine.id}/restart`, {});

async function rowOf(machine: Machine) {
  return harness.test.db
    .selectFrom("server_restart")
    .selectAll()
    .where("target", "=", machine.id)
    .orderBy("created_at", "desc")
    .executeTakeFirstOrThrow();
}

/** One run of the restart's job, as a worker makes it: whether it goes on. */
async function step(machine: Machine, attempt = 1): Promise<"more" | "ended"> {
  const row = await rowOf(machine);
  const definition = serverRestartJob(harness.services);
  try {
    await definition.run(
      { restartId: row.id },
      {
        db: harness.test.db,
        log: silentLogger,
        signal: new AbortController().signal,
        job: { id: row.job_id ?? 0, kind: definition.kind, payload: {}, attempt, maxAttempts: 10 },
      },
    );
    return "ended";
  } catch (error) {
    if (error instanceof DeferJob) return "more";
    throw error;
  }
}

async function finish(machine: Machine): Promise<void> {
  for (let n = 0; n < 12; n++) if ((await step(machine)) === "ended") return;
  throw new Error(`the restart never ended: ${JSON.stringify(await rowOf(machine))}`);
}

async function view(machine: Machine, browser = owner): Promise<SecurityUpdatesView> {
  return (await browser.get(`/servers/${machine.id}/security-updates`)).body.updates;
}

/** The first `server` event of a server's live events, as this person gets it. */
async function liveServer(browser: Browser, id: string): Promise<Record<string, unknown>> {
  const headers = new Headers();
  headers.set("cookie", [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
  const controller = new AbortController();
  const response = await harness.app.request(
    `/api/v1/servers/${id}/setup/events`,
    { headers, signal: controller.signal },
    { peerAddress: "127.0.0.1" },
  );
  expect(response.status).toBe(200);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const found = /event: ?server\n(?:id:.*\n)?data: ?(.*)\n/.exec(text);
      if (found) return JSON.parse(found[1] as string).server;
      const next = await reader.read();
      if (next.done) throw new Error(`no server event: ${text}`);
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
  }
}

async function refusal(machine: Machine): Promise<string> {
  const reply = await press(machine);
  expect(reply.status).toBe(409);
  return reply.body.error.message;
}

describe("everything runs again (46.7)", () => {
  test("waits for a new boot, then for what ran before", async () => {
    const machine = await machineFor();
    const web = await service(machine, "Web");
    const shop = await service(machine, "Shop API");
    machine.container("web", of(web));
    machine.container("shop", of(shop));
    machine.container("stopped", of(shop), { state: "exited" });
    machine.container("mine", {});

    const answer = await press(machine);
    expect(answer.status).toBe(202);
    expect(answer.body.updates.lastRestart).toMatchObject({
      state: "restarting",
      step: "stopping",
    });
    expect(await step(machine)).toBe("more");
    expect(machine.asked).toBe(1);
    expect((await view(machine)).lastRestart).toMatchObject({ step: "waiting", services: 2 });
    // The runner from before is still there: nothing was restarted yet.
    expect(await step(machine)).toBe("more");
    expect((await rowOf(machine)).step).toBe("waiting");

    machine.down();
    expect(await step(machine)).toBe("more");
    await machine.up("web", "shop");
    expect(await step(machine)).toBe("more");
    expect((await view(machine)).lastRestart).toMatchObject({ step: "checking" });
    await finish(machine);

    expect((await view(machine)).lastRestart).toMatchObject({
      state: "done",
      step: null,
      services: 2,
      down: [],
      error: null,
      away: false,
    });
    // They came back by themselves; what Nearzero didn't create didn't, and was started.
    expect(machine.started()).toEqual(["mine"]);
    expect(machine.asked).toBe(1);
    expect(harness.services.runners.isHeld(machine.id)).toBe(false);
    // A security check follows, so the card's line goes with what it finds.
    const check = await harness.test.db
      .selectFrom("job")
      .select("payload")
      .where("kind", "=", "servers.security-updates-check")
      .execute();
    expect(check.map((job) => (job.payload as { target: string }).target)).toEqual([machine.id]);
    const audit = await harness.test.db
      .selectFrom("audit_event")
      .select(["action", "actor_kind", "details"])
      .where("target_id", "=", machine.id)
      .where("action", "like", "server.restart%")
      .orderBy("id")
      .execute();
    expect(audit.map((row) => [row.action, row.actor_kind])).toEqual([
      ["server.restart-started", "person"],
      ["server.restart-finished", "system"],
    ]);
    expect(audit[1]?.details).toMatchObject({
      result: "restarted",
      services: 2,
      others: 1,
      started: ["mine"],
      down: [],
    });
  });

  test("starts what stayed down: databases first, a stack in its own order, never what was stopped", async () => {
    const machine = await machineFor();
    const stack = await service(machine, "Stack", {
      kind: "compose",
      settings: {
        composeInventory: {
          services: [
            { name: "web", port: 3000, dependsOn: ["api"], published: [] },
            { name: "api", port: 4000, dependsOn: ["db"], published: [] },
            { name: "db", port: null, dependsOn: [], published: [] },
          ],
          volumes: [],
        },
      },
    });
    const data = await service(machine, "Orders", { kind: "postgres" });
    const inner = (name: string) => ({ ...of(stack), "com.docker.compose.service": name });
    machine.container("s-web", inner("web"));
    machine.container("s-api", inner("api"));
    machine.container("s-db", inner("db"));
    machine.container("s-once", inner("migrate"), { state: "exited" });
    machine.container("orders", of(data));
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up();
    await finish(machine);
    expect(machine.started()).toEqual(["orders", "s-db", "s-api", "s-web"]);
    expect((await view(machine)).lastRestart).toMatchObject({ state: "done", down: [] });
  });

  test("gives what comes back by itself its time first", async () => {
    restartTimes.aloneMs = 60_000;
    const machine = await machineFor();
    machine.container("web", of(await service(machine, "Web")));
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up();
    for (let n = 0; n < 4; n++) expect(await step(machine)).toBe("more");
    expect(machine.started()).toEqual([]);
    await harness.test.db
      .updateTable("server_restart")
      .set({ back_at: new Date(Date.now() - 61_000) })
      .execute();
    await finish(machine);
    expect(machine.started()).toEqual(["web"]);
  });

  test("a container that ends again gets its time before the next start", async () => {
    restartTimes.againMs = [60_000, 60_000];
    const machine = await machineFor();
    const web = machine.container("web", of(await service(machine, "Web")));
    machine.runner.crashing.set(web.image, "the database is starting up\n");
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up();
    for (let n = 0; n < 4; n++) expect(await step(machine)).toBe("more");
    expect(machine.started()).toEqual(["web"]);
    // A minute later its database is ready.
    machine.runner.crashing.delete(web.image);
    await harness.test.db
      .updateTable("server_restart")
      .set({
        starts: JSON.stringify({
          [web.id]: { times: 1, at: new Date(Date.now() - 61_000).toISOString() },
        }) as never,
      })
      .execute();
    await finish(machine);
    expect(machine.started()).toEqual(["web", "web"]);
    expect((await view(machine)).lastRestart).toMatchObject({ state: "done", down: [] });
  });

  test("one that a person stops meanwhile stays stopped", async () => {
    restartTimes.aloneMs = 60_000;
    const machine = await machineFor();
    const web = await service(machine, "Web");
    machine.container("web", of(web));
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up();
    for (let n = 0; n < 2; n++) expect(await step(machine)).toBe("more");
    await harness.test.db
      .updateTable("service")
      .set({ status: "stopped" })
      .where("id", "=", web)
      .execute();
    restartTimes.aloneMs = 0;
    await finish(machine);
    expect(machine.started()).toEqual([]);
    expect((await view(machine)).lastRestart).toMatchObject({ state: "done", down: [] });
  });

  test("Nearzero away while it checks: the services get their time from when it is back", async () => {
    const machine = await machineFor();
    machine.container("web", of(await service(machine, "Web")));
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up();
    expect(await step(machine)).toBe("more");
    expect((await rowOf(machine)).step).toBe("checking");
    // Ten minutes pass with nobody looking, and its runner isn't back at Nearzero yet.
    const ago = new Date(Date.now() - 10 * 60_000);
    await harness.test.db
      .updateTable("server_restart")
      .set({ back_at: ago, updated_at: ago })
      .execute();
    machine.runner.disconnect();
    expect(await step(machine)).toBe("more");
    expect(await step(machine)).toBe("more");
    await machine.runner.reconnect();
    await finish(machine);
    expect(machine.started()).toEqual(["web"]);
    expect((await view(machine)).lastRestart).toMatchObject({ state: "done", down: [] });
  });

  test("a Swarm service counts by its new containers and is never started by Nearzero", () => {
    const labels = { ...of("s1"), "com.docker.swarm.task.id": "t1" };
    const list = [
      { id: "a", name: "a", image: "i", state: "running", status: "Up", labels, createdAt: 1 },
      { id: "b", name: "b", image: "i", state: "running", status: "Up", labels, createdAt: 1 },
    ];
    const before = runningContainers(list, { others: false });
    expect(before).toHaveLength(2);
    expect(before.every((item) => item.swarm)).toBe(true);
    const gone = { name: "web.1", state: "exited", status: "Exited (0)", labels };
    const fresh = { name: "web.1", state: "running", status: "Up 3 seconds", labels };
    const after = [
      { id: "a", ...gone },
      { id: "c", ...fresh },
    ];
    expect(stillDown(before, after)).toHaveLength(1);
    expect(stillDown(before, [...after, { id: "d", ...fresh }])).toEqual([]);
    // Someone else's: Swarm starts new ones, and the old one stays behind.
    const other = { id: "x", name: "foo", service: null, healthy: true, swarm: true };
    expect(stillDown([other], [{ id: "x", ...gone, labels: {} }])).toEqual([]);
  });

  test("one a deploy was replacing stays stopped while the new one uses the same data", () => {
    const box = (id: string, deployment: string, state: string) => ({
      id,
      name: id,
      state,
      status: state === "running" ? "Up" : "Exited (0)",
      labels: { ...of("s1"), [NEARZERO_LABELS.deployment]: deployment },
    });
    const before = [
      { id: "old", name: "old", service: "s1", healthy: true, swarm: false },
      { id: "new", name: "new", service: "s1", healthy: true, swarm: false },
    ];
    const ids = (list: ReturnType<typeof box>[]) => stillDown(before, list).map((item) => item.id);
    expect(ids([box("old", "d1", "exited"), box("new", "d2", "running")])).toEqual([]);
    // With neither running there is nothing in its way.
    expect(ids([box("old", "d1", "exited")])).toEqual(["old", "new"]);
  });

  test("a health check that passed must pass again; one that failed before needn't", () => {
    const item = (id: string, status: string) => ({
      id,
      name: id,
      image: "i",
      state: "running",
      status,
      labels: of(id),
      createdAt: 1,
    });
    const before = runningContainers(
      [item("a", "Up 2 days (healthy)"), item("b", "Up 2 days (unhealthy)")],
      { others: false },
    );
    expect(
      stillDown(before, [
        item("a", "Up 5 seconds (health: starting)"),
        item("b", "Up 5 seconds (health: starting)"),
      ]).map((row) => row.id),
    ).toEqual(["a"]);
    expect(
      stillDown(before, [item("a", "Up 1 minute (healthy)"), item("b", "Up 1 minute")]),
    ).toEqual([]);
  });
});

describe("containers Nearzero didn't create (46.7)", () => {
  test("they start again too, after the services, and are named to who may restart the server", async () => {
    const machine = await machineFor();
    const web = await service(machine, "Web");
    machine.container("web", of(web));
    machine.container("tunnel", {});
    machine.container("off", {}, { state: "exited" });
    machine.container("router", { [NEARZERO_LABELS.component]: "router" });
    machine.container("helper", { [NEARZERO_LABELS.managed]: "true" });
    const once = machine.container("once", {});
    const broken = machine.container("broken", {});
    machine.runner.crashing.set(broken.image, "no such file\n");
    machine.container("theirs_web.1.q8f2v0y3m5n7p9r1t3u5w7x9z", {});

    await machine.runner.sendState();
    expect((await owner.get(`/servers/${machine.id}/restart`)).body.plan).toEqual({
      services: ["Web"],
      others: ["broken", "once", "theirs_web.1.q8f2v0y3m5n7p9r1t3u5w7x9z", "tunnel"],
    });

    await press(machine);
    await step(machine);
    machine.down();
    // Docker removes a `docker run --rm` when it ends.
    machine.runner.containers.delete(once.id);
    await machine.up();
    for (let n = 0; n < 8; n++) await step(machine);
    const started = machine.started();
    expect(started[0]).toBe("web");
    expect([...new Set(started)].sort()).toEqual(["broken", "tunnel", "web"]);
    expect(started.filter((name) => name === "broken")).toHaveLength(3);
    await harness.test.db
      .updateTable("server_restart")
      .set({ back_at: new Date(Date.now() - restartTimes.servicesMs) })
      .execute();
    expect(await step(machine)).toBe("ended");
    await machine.runner.sendState();
    expect((await view(machine)).lastRestart).toMatchObject({
      state: "done",
      services: 1,
      others: 2,
      down: ["broken"],
    });

    // A member who may see the server, not manage it, reads nothing of them.
    const policy = await owner.post("/workspace/policies", {
      name: "Web only",
      description: "",
      capabilities: [],
      scope: { serverIds: [machine.id], serviceIds: [web] },
    });
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com", {
      policyIds: [policy.body.policy.id],
    });
    expect((await member.get(`/servers/${machine.id}/restart`)).status).toBe(403);
    const seen = await member.get(`/servers/${machine.id}/security-updates`);
    expect(seen.body.updates.lastRestart).toMatchObject({ services: 1, others: 0, down: [] });
    expect(JSON.stringify(seen.body)).not.toContain("broken");
    expect((await owner.get("/servers/not-a-server/restart")).status).toBe(404);

    // A day later whether it should run is its owner's business alone.
    await harness.test.db
      .updateTable("server_restart")
      .set({ finished_at: new Date(Date.now() - 25 * 3_600_000) })
      .execute();
    expect((await view(machine)).lastRestart?.down).toEqual([]);
  });

  test("they start last, also after a stack's own order", async () => {
    const machine = await machineFor();
    const stack = await service(machine, "Stack", {
      kind: "compose",
      settings: {
        composeInventory: {
          services: [
            { name: "web", port: 3000, dependsOn: ["db"], published: [] },
            { name: "db", port: null, dependsOn: [], published: [] },
          ],
          volumes: [],
        },
      },
    });
    machine.container("tunnel", {});
    machine.container("s-web", { ...of(stack), "com.docker.compose.service": "web" });
    machine.container("s-db", { ...of(stack), "com.docker.compose.service": "db" });
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up();
    await finish(machine);
    expect(machine.started()).toEqual(["s-db", "s-web", "tunnel"]);
  });

  test("a job that runs to its end is run again once, and is no trouble", async () => {
    const machine = await machineFor();
    machine.container("web", of(await service(machine, "Web")));
    const job = machine.container("nightly", {});
    machine.runner.ending.add(job.image);
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up();
    await finish(machine);
    expect(machine.started()).toEqual(["web", "nightly"]);
    expect((await view(machine)).lastRestart).toMatchObject({ state: "done", down: [] });
  });
});

describe("what somebody is told before it (46.7)", () => {
  test("two services with one name say where they are; other workspaces' are counted", async () => {
    const machine = await machineFor();
    const first = await service(machine, "Web");
    const second = await service(machine, "Web");
    const api = await service(machine, "API");
    machine.container("web-1", of(first));
    machine.container("web-2", of(second));
    machine.container("api", of(api));
    await machine.runner.sendState();
    const plan = async () => (await owner.get(`/servers/${machine.id}/restart`)).body.plan;
    expect((await plan()).services).toEqual([
      "API",
      `Web (Shop ${projects - 2} / development)`,
      `Web (Shop ${projects - 1} / development)`,
    ]);
    // The host runs services of other workspaces too; here one of those moves to such a workspace.
    const other = await harness.test.db
      .insertInto("workspace")
      .values({ name: "Beta", slug: "beta" } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    await harness.test.db.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx);
      for (const table of ["service", "environment", "project"] as const) {
        const id =
          table === "service" ? "id" : `(select ${table}_id from service where id = '${second}')`;
        await sql`update ${sql.table(table)} set workspace_id = ${other.id}
          where id = ${table === "service" ? sql`${second}` : sql.raw(id)}`.execute(trx);
      }
    });
    expect((await plan()).services).toEqual(["API", "Web", "1 service in other workspaces"]);
  });
});

describe("a restart Nearzero didn't start (46.7)", () => {
  /** A server whose runner names its boot, with one service running and one stopped. */
  async function told(): Promise<{ machine: Machine; web: string }> {
    const machine = await machineFor();
    machine.runner.disconnect();
    machine.runner.bootId = "boot-a";
    await machine.runner.reconnect();
    const web = await service(machine, "Web");
    const off = await service(machine, "Off");
    machine.container("web", of(web));
    machine.container("off", of(off));
    machine.container("tunnel", {});
    await harness.test.db
      .updateTable("service")
      .set({ status: "stopped" })
      .where("id", "=", off)
      .execute();
    await machine.runner.sendState();
    return { machine, web };
  }
  const rows = () => harness.test.db.selectFrom("server_restart").selectAll().execute();

  /** The names of what ran there, as Nearzero has it written down. */
  async function ranOf(machine: Machine): Promise<string[]> {
    const row = await harness.test.db
      .selectFrom("runner")
      .select("ran")
      .where("server_id", "=", machine.id)
      .executeTakeFirstOrThrow();
    return (row.ran as { name: string }[]).map((item) => item.name).sort();
  }

  /** Waits for a report to be written: how long that takes depends on the computer. */
  async function waitForRan(machine: Machine, names: string[]): Promise<void> {
    for (let n = 0; n < 200; n++) {
      if ((await ranOf(machine)).join() === names.join()) return;
      await Bun.sleep(25);
    }
    expect(await ranOf(machine)).toEqual(names);
  }

  test("its services that ran start again, and it is written down as somebody else's", async () => {
    const { machine } = await told();
    // It goes down: Docker stops the containers and the runner still says so.
    for (const item of machine.runner.containers.values()) item.state = "exited";
    await machine.runner.sendState();
    machine.runner.disconnect();
    machine.runner.bootId = "boot-b";
    await machine.runner.reconnect();
    expect(await rows()).toMatchObject([
      { outside: true, requested_by: null, state: "running", step: "checking" },
    ]);
    expect((await view(machine)).lastRestart).toMatchObject({ state: "restarting", services: 2 });
    await finish(machine);
    // Not the one its person had stopped, nor what Nearzero didn't create.
    expect(machine.started()).toEqual(["web"]);
    expect((await view(machine)).lastRestart).toMatchObject({ state: "done", down: [] });
    const audit = await harness.test.db
      .selectFrom("audit_event")
      .select(["action", "actor_kind", "details"])
      .where("target_id", "=", machine.id)
      .where("action", "like", "server.restart%")
      .execute();
    expect(audit).toMatchObject([
      {
        action: "server.restart-finished",
        actor_kind: "system",
        details: { outside: true, started: ["Web"], down: [] },
      },
    ]);
  });

  test("in the middle of a database's deploy, the old one never starts beside the new one", async () => {
    const { machine } = await told();
    const data = await service(machine, "Orders", { kind: "postgres" });
    const deploy = (id: string) => ({ ...of(data), [NEARZERO_LABELS.deployment]: id });
    const old = machine.container("orders-old", deploy("d1"));
    await machine.runner.sendState();
    // The deploy stops the old one and starts the new one on the same volume.
    await harness.services.runners.command(machine.id, "container.stop", { id: old.id });
    machine.container("orders-new", deploy("d2"));
    await machine.runner.sendState();
    await waitForRan(machine, ["off", "orders-new", "web"]);
    machine.down();
    machine.runner.bootId = "boot-b";
    await machine.up("web");
    await finish(machine);
    expect(machine.started()).toEqual(["orders-new"]);
    expect(old.state).toBe("exited");
  });

  test("a database stopped right before its server went down stays stopped, reported or not", async () => {
    const { machine } = await told();
    const data = await service(machine, "Orders", { kind: "postgres" });
    const old = machine.container("ledger-old", {
      ...of(data),
      [NEARZERO_LABELS.deployment]: "d1",
    });
    await machine.runner.sendState();
    await waitForRan(machine, ["ledger-old", "off", "web"]);
    // The deploy stops it, and the power goes before the runner reports again.
    await harness.services.runners.command(machine.id, "container.stop", { id: old.id });
    // Nearzero's own record says so at once: it may go down with the server.
    expect(await ranOf(machine)).toEqual(["off", "web"]);
    // A report from just before the stop is written late.
    await harness.test.db
      .updateTable("runner")
      .set({ ran: JSON.stringify([{ id: old.id, service: data, name: "ledger-old" }]) })
      .where("server_id", "=", machine.id)
      .execute();
    machine.down();
    machine.runner.bootId = "boot-b";
    await machine.up("web");
    await finish(machine);
    expect(machine.started()).toEqual([]);
    expect(old.state).toBe("exited");
  });

  test("of two containers that both ran for one database, only the newest starts; an app's both do", async () => {
    const { machine } = await told();
    const data = await service(machine, "Orders", { kind: "postgres" });
    const app = await service(machine, "Checkout");
    const at = Date.now();
    for (const [name, id, deploy, createdAt] of [
      ["stock-new", data, "d2", at + 2_000],
      ["stock-old", data, "d1", at],
      ["checkout-old", app, "d1", at],
      ["checkout-new", app, "d2", at + 2_000],
    ] as const) {
      machine.container(name, { ...of(id), [NEARZERO_LABELS.deployment]: deploy }, { createdAt });
    }
    await machine.runner.sendState();
    await waitForRan(machine, [
      "checkout-new",
      "checkout-old",
      "off",
      "stock-new",
      "stock-old",
      "web",
    ]);
    machine.down();
    machine.runner.bootId = "boot-b";
    await machine.up("web");
    await finish(machine);
    expect(machine.started().sort()).toEqual(["checkout-new", "checkout-old", "stock-new"]);
  });

  test("a server set up again, maybe on another machine, didn't restart", async () => {
    const { machine } = await told();
    const { token } = await createJoinToken(harness.test.db, machine.id);
    await redeemJoinToken(harness.test.db, token);
    machine.runner.disconnect();
    machine.runner.containers.clear();
    machine.runner.bootId = "boot-other";
    await machine.runner.reconnect();
    expect(await rows()).toEqual([]);
  });

  test("gone again for long while its services are checked: they start when it is back", async () => {
    const { machine } = await told();
    machine.down();
    machine.runner.bootId = "boot-b";
    await machine.up();
    machine.runner.disconnect();
    await Bun.sleep(50);
    // However long it takes, its services keep their time.
    await harness.test.db
      .updateTable("server_restart")
      .set({ back_at: new Date(Date.now() - 2 * restartTimes.servicesMs) })
      .execute();
    expect(await step(machine)).toBe("more");
    expect((await rowOf(machine)).back_at?.getTime()).toBeGreaterThan(Date.now() - 60_000);
    // Given up on, and looked after once it is back.
    const long = Date.now() + restartTimes.backMs + 1_000;
    setSystemTime(new Date(long));
    await harness.test.db.updateTable("server_restart").set({ updated_at: new Date() }).execute();
    expect(await step(machine)).toBe("ended");
    expect((await rowOf(machine)).failure_kind).toBe("no_return");
    machine.runner.bootId = "boot-c";
    await machine.up();
    await onServerBack(harness.services, machine.id);
    await finish(machine);
    expect(machine.started()).toEqual(["web"]);
    expect(await rowOf(machine)).toMatchObject({ state: "succeeded", outside: true });
  });

  test("the first boot it hears of, and the same one again, are no restart", async () => {
    const { machine } = await told();
    expect(await rows()).toEqual([]);
    machine.runner.disconnect();
    await machine.runner.reconnect();
    expect(await rows()).toEqual([]);
    // An older runner says nothing of it.
    machine.runner.disconnect();
    machine.runner.bootId = undefined;
    await machine.runner.reconnect();
    expect(await rows()).toEqual([]);
  });

  test("a server that ran nothing of Nearzero's has nothing to look after", async () => {
    const machine = await machineFor();
    machine.runner.disconnect();
    machine.runner.bootId = "boot-a";
    await machine.runner.reconnect();
    machine.container("tunnel", {});
    await machine.runner.sendState();
    machine.runner.disconnect();
    machine.runner.bootId = "boot-b";
    await machine.runner.reconnect();
    expect(await rows()).toEqual([]);
  });

  test("Nearzero's own restart stays one restart", async () => {
    const { machine } = await told();
    await press(machine);
    await step(machine);
    machine.down();
    machine.runner.bootId = "boot-b";
    await machine.up();
    expect(await rows()).toHaveLength(1);
    await finish(machine);
    expect(machine.started()).toEqual(["web", "tunnel"]);
    expect(await rows()).toMatchObject([{ outside: false, state: "succeeded" }]);
  });

  test("going down again while its services are checked gives them their time anew", async () => {
    const { machine } = await told();
    machine.down();
    machine.runner.bootId = "boot-b";
    await machine.up();
    const long = new Date(Date.now() - 4 * 60_000);
    await harness.test.db
      .updateTable("server_restart")
      .set({ back_at: long, starts: JSON.stringify({ x: { times: 3, at: long } }) as never })
      .execute();
    machine.down();
    machine.runner.bootId = "boot-c";
    await machine.up();
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ state: "running", step: "checking", starts: {} });
    expect(row?.back_at?.getTime()).toBeGreaterThan(Date.now() - 60_000);
    await finish(machine);
    expect(machine.started()).toEqual(["web"]);
  });
});

describe("something stays down", () => {
  test("it is named, to those who may see it, until it runs again", async () => {
    const machine = await machineFor();
    const web = await service(machine, "Web");
    const shop = await service(machine, "Shop API");
    machine.container("web", of(web));
    const broken = machine.container("shop", of(shop));
    machine.runner.crashing.set(broken.image, "no such file\n");
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up("web");
    for (let n = 0; n < 8; n++) await step(machine);
    // Tried a few times, never more.
    expect(machine.started()).toEqual(["shop", "shop", "shop"]);
    await harness.test.db
      .updateTable("server_restart")
      .set({ back_at: new Date(Date.now() - restartTimes.servicesMs) })
      .execute();
    expect(await step(machine)).toBe("ended");
    expect((await view(machine)).lastRestart).toMatchObject({
      state: "done",
      services: 2,
      down: ["Shop API"],
    });
    const list = (await owner.get("/servers")).body.servers as {
      id: string;
      lastRestart: unknown;
    }[];
    expect(list.find((item) => item.id === machine.id)?.lastRestart).toMatchObject({
      down: ["Shop API"],
    });

    // A member given the server and one of the two services reads only that one's.
    const policy = await owner.post("/workspace/policies", {
      name: "Web only",
      description: "",
      capabilities: [],
      scope: { serverIds: [machine.id], serviceIds: [web] },
    });
    expect(policy.status).toBe(201);
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com", {
      policyIds: [policy.body.policy.id],
    });
    const seen = await member.get(`/servers/${machine.id}/security-updates`);
    expect(seen.status).toBe(200);
    expect(seen.body.updates.lastRestart).toMatchObject({ services: 1, down: [] });
    expect(JSON.stringify(seen.body)).not.toContain("Shop API");
    // Nor in the server's live events, which an open window and the card follow.
    const live = await liveServer(member, machine.id);
    expect(live).toMatchObject({ services: 1, lastRestart: { services: 1, down: [] } });
    expect(JSON.stringify(live)).not.toContain("Shop API");
    expect(await liveServer(owner, machine.id)).toMatchObject({
      services: 2,
      lastRestart: { down: ["Shop API"] },
    });

    broken.state = "running";
    await machine.runner.sendState();
    expect((await view(machine)).lastRestart?.down).toEqual([]);
    broken.state = "exited";
    await machine.runner.sendState();
    expect((await view(machine)).lastRestart?.down).toEqual(["Shop API"]);
    // Stopped by a person since: it is meant to be down.
    await harness.test.db
      .updateTable("service")
      .set({ status: "stopped" })
      .where("id", "=", shop)
      .execute();
    expect((await view(machine)).lastRestart?.down).toEqual([]);
  });
});

describe("a service of several containers", () => {
  test("one of them down counts, whatever its others do", async () => {
    const machine = await machineFor();
    const shop = await service(machine, "Shop");
    machine.container("shop-web", of(shop));
    machine.container("shop-worker", of(shop));
    const data = machine.container("shop-db", of(shop));
    machine.runner.crashing.set(data.image, "no space left on device\n");
    await press(machine);
    await step(machine);
    machine.down();
    await machine.up("shop-web", "shop-worker");
    for (let n = 0; n < 5; n++) await step(machine);
    await harness.test.db
      .updateTable("server_restart")
      .set({ back_at: new Date(Date.now() - restartTimes.servicesMs) })
      .execute();
    expect(await step(machine)).toBe("ended");
    await machine.runner.sendState();
    expect((await view(machine)).lastRestart).toMatchObject({ services: 1, down: ["Shop"] });
    data.state = "running";
    await machine.runner.sendState();
    expect((await view(machine)).lastRestart?.down).toEqual([]);
  });
});

describe("the server itself", () => {
  test("a runner that only reconnects, from the same boot, is no restart", async () => {
    const machine = await machineFor();
    await press(machine);
    await step(machine);
    machine.runner.disconnect();
    await Bun.sleep(5);
    await machine.runner.reconnect();
    expect(await step(machine)).toBe("more");
    expect((await rowOf(machine)).step).toBe("waiting");
    await harness.test.db
      .updateTable("server_restart")
      .set({ sent_at: new Date(Date.now() - restartTimes.sameBootMs) })
      .execute();
    expect(await step(machine)).toBe("ended");
    expect((await view(machine)).lastRestart).toMatchObject({
      state: "failed",
      error: SERVER_RESTART_TEXT.notRestarted,
      away: false,
    });
    expect(harness.services.runners.isHeld(machine.id)).toBe(false);
  });

  test("Nearzero stopping in the middle goes on where it was, and never asks twice", async () => {
    const machine = await machineFor();
    machine.container("web", of(await service(machine, "Web")));
    await press(machine);
    await step(machine);
    machine.down();
    // The same row, another attempt: a new Nearzero took the job over.
    expect(await step(machine, 2)).toBe("more");
    await machine.up("web");
    await finish(machine);
    expect(machine.asked).toBe(1);
  });

  test("one that doesn't come back says so, and is looked after when it does", async () => {
    const machine = await machineFor();
    machine.container("web", of(await service(machine, "Web")));
    await press(machine);
    await step(machine);
    machine.down();
    await harness.test.db
      .updateTable("server_restart")
      .set({ sent_at: new Date(Date.now() - restartTimes.backMs) })
      .execute();
    expect(await step(machine)).toBe("ended");
    expect((await view(machine)).lastRestart).toMatchObject({
      state: "failed",
      away: true,
      error: null,
    });
    await machine.up();
    // Its runner connecting starts the check again (runners/wiring.ts).
    await onServerBack(harness.services, machine.id);
    expect((await rowOf(machine)).state).toBe("running");
    await finish(machine);
    expect(machine.started()).toEqual(["web"]);
    expect(machine.asked).toBe(1);
    expect((await view(machine)).lastRestart).toMatchObject({
      state: "done",
      down: [],
      away: false,
    });
    // One that went well isn't opened again.
    await onServerBack(harness.services, machine.id);
    expect((await rowOf(machine)).state).toBe("succeeded");
  });

  test("a server that couldn't start again by itself is never asked", async () => {
    for (const [answer, reason] of [
      [["::nz::refused no-init"], SERVER_RESTART_TEXT.noInit],
      [["::nz::refused docker"], SERVER_RESTART_TEXT.dockerNotAtBoot],
      [["::nz::refused nearzero-runner"], SERVER_RESTART_TEXT.runnerNotAtBoot],
      [["sudo: a password is required"], "the user ubuntu needs passwordless sudo."],
    ] as const) {
      expect(readAnswer(answer.join("\n"), 4, "ubuntu").problem).toBe(reason);
    }
    const machine = await machineFor();
    machine.refuses = ["::nz::refused no-init"];
    await press(machine);
    expect(await step(machine)).toBe("ended");
    expect(machine.asked).toBe(0);
    expect((await view(machine)).lastRestart).toMatchObject({
      state: "failed",
      error: SERVER_RESTART_TEXT.noInit,
    });
  });
});

describe("what the server is doing when it is asked", () => {
  /** Restarts a server whose runner is in the middle of `kind`; times it was asked to restart. */
  async function during(kind: "site.screenshot" | "image.pull", params: object): Promise<number> {
    const machine = await machineFor(kind.replace(".", "-"));
    const going = Promise.withResolvers<void>();
    const end = Promise.withResolvers<object>();
    machine.runner.extraHandlers.set(kind, () => {
      going.resolve();
      return end.promise;
    });
    const command = harness.services.runners
      .command(machine.id, kind, params as never)
      .catch(() => null);
    await going.promise;
    expect((await press(machine)).status).toBe(202);
    expect(await step(machine)).toBe("more");
    const asked = machine.asked;
    end.resolve({});
    await command;
    if (asked === 0) {
      // It goes on once that work ended.
      expect(await step(machine)).toBe("more");
      expect(machine.asked).toBe(1);
    }
    return asked;
  }

  test("other work is waited for; a picture of an app for its card isn't", async () => {
    expect(await during("image.pull", { image: "nginx:1" })).toBe(0);
    // Its browser can take minutes to download, and the next deploy takes a new one.
    const shot = { serviceId: crypto.randomUUID(), container: "web", port: 3000 };
    expect(await during("site.screenshot", shot)).toBe(1);
  });
});

describe("when it is refused", () => {
  test("work on the server, a restart going, an unconnected runner and a server not set up", async () => {
    const machine = await machineFor();
    const { db } = harness.test;
    const workspace = await db
      .selectFrom("server")
      .select("workspace_id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("deployment")
      .values({
        workspace_id: workspace.workspace_id,
        service_kind: "application",
        service_name: "web",
        app_name: "web",
        project_name: "Shop",
        environment_name: "production",
        server_id: machine.id,
        server_name: "prod-1",
        status: "building",
        trigger: "manual",
      })
      .execute();
    expect(await refusal(machine)).toBe("A deploy is running on prod-1. Try again when it ends.");
    await db.deleteFrom("deployment").execute();
    await db
      .insertInto("job")
      .values({
        kind: "servers.security-updates-run",
        payload: JSON.stringify({ target: machine.id }) as never,
        state: "queued",
      } as never)
      .execute();
    expect(await refusal(machine)).toContain("Security updates are already being installed");
    await db.deleteFrom("job").execute();

    expect((await press(machine)).status).toBe(202);
    expect(await refusal(machine)).toBe("prod-1 is already restarting.");
    expect((await owner.post(`/servers/${machine.id}/security-updates/run`, {})).status).toBe(409);
    expect((await owner.post(`/servers/${machine.id}/setup`, {})).status).toBe(409);
    expect((await owner.delete(`/servers/${machine.id}`)).status).toBe(409);
    await db.deleteFrom("server_restart").execute();

    machine.runner.disconnect();
    expect(await refusal(machine)).toBe(SERVER_RESTART_TEXT.offline("prod-1"));
    const fresh = await addServer(harness, owner, "fresh", "not_started");
    const early = await owner.post(`/servers/${fresh}/restart`, {});
    expect(early.body.error.message).toBe(SERVER_RESTART_TEXT.notSetUp("fresh"));
    expect(machine.asked).toBe(0);
  });

  test("a member without the right, and the host's for those who may not manage it", async () => {
    const machine = await machineFor();
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com");
    expect([403, 404]).toContain((await press(machine, member)).status);
    expect([403, 404]).toContain((await member.post("/servers/host/restart", {})).status);
    expect(await harness.test.db.selectFrom("server_restart").select("id").execute()).toEqual([]);
  });

  test("work already sent waits as long as a restart can take", async () => {
    const machine = await machineFor();
    const hub = harness.services.runners;
    const release = hub.holdWork(machine.id, 60_000);
    const update = hub.holdWork(machine.id, 0);
    let done = false;
    const work = hub
      .command(machine.id, "volume.create", { name: "data", labels: {} } as never)
      .then(() => {
        done = true;
      });
    await Bun.sleep(400);
    update();
    update();
    await Bun.sleep(300);
    expect(done).toBe(false);
    release();
    await work;
    expect(hub.isHeld(machine.id)).toBe(false);
  });

  test("a deploy waits for it, and one whose job is gone holds nothing", async () => {
    const machine = await machineFor();
    const web = await service(machine, "Web");
    await press(machine);
    const { workspace_id } = await harness.test.db
      .selectFrom("server")
      .select("workspace_id")
      .where("id", "=", machine.id)
      .executeTakeFirstOrThrow();
    const { deployment } = await requestDeploy(harness.test.db, {
      serviceId: web,
      workspaceId: workspace_id,
      trigger: "manual",
      requestedBy: null,
    });
    expect(
      await startBuilding(harness.test.db, deployment.id, { log: silentLogger }),
    ).toMatchObject({
      start: false,
      serverBusy: { serverName: "prod-1", restarting: true },
    });
    await harness.test.db.deleteFrom("job").where("kind", "=", "servers.restart").execute();
    await harness.test.db
      .updateTable("server_restart")
      .set({ updated_at: new Date(Date.now() - 11 * 60_000) })
      .execute();
    expect(
      await startBuilding(harness.test.db, deployment.id, { log: silentLogger }),
    ).toMatchObject({
      start: true,
    });
    expect((await rowOf(machine)).state).toBe("failed");
  });
});
