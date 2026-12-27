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
import { NEARZERO_LABELS } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { isSwarmTask, RAN_KEPT_MS, RanLately, type SeenContainer } from "../src/runners/ran.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { whileHandled } from "../src/services/handled.ts";
import { containersLive, OFFLINE_AFTER_MS } from "../src/services/live.ts";
import { FakeRunner } from "./support/fake-runner.ts";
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
 * What became of a running service since (spec 5.2): by its containers and its server, as the
 * console reads it for the services a page shows, never as the last deploy left it.
 */

setDefaultTimeout(60_000);

const of = (id: string) => ({ [NEARZERO_LABELS.service]: id });
const box = (state: string, status: string, more: Partial<SeenContainer> = {}): SeenContainer => ({
  id: `${state}${status}`,
  name: "web",
  labels: of("s"),
  state,
  status,
  ...more,
});

describe("by its containers", () => {
  test("up, starting, unhealthy or down", () => {
    const app = (...all: SeenContainer[]) => containersLive(all, "s", "application");
    expect(app(box("running", "Up 2 hours"))).toBe("up");
    expect(app(box("running", "Up 2 hours (healthy)"))).toBe("up");
    expect(app(box("running", "Up 2 seconds (health: starting)"))).toBe("starting");
    expect(app(box("running", "Up 2 hours (unhealthy)"))).toBe("unhealthy");
    expect(app(box("exited", "Exited (0) 3 minutes ago"))).toBe("down");
    expect(app(box("restarting", "Restarting (1) 2 seconds ago"))).toBe("down");
    expect(app()).toBe("down");
    // Another service's container says nothing of this one.
    expect(app(box("running", "Up", { labels: of("other") }))).toBe("down");
    // An older version of an app, left stopped behind the one that serves.
    expect(app(box("exited", "Exited (137)"), box("running", "Up"))).toBe("up");
  });

  test("a stack is down when one of its containers crashed, not when one ran to its end", () => {
    const stack = (...all: SeenContainer[]) => containersLive(all, "s", "compose");
    expect(stack(box("running", "Up"), box("exited", "Exited (0) an hour ago"))).toBe("up");
    expect(stack(box("running", "Up"), box("exited", "Exited (1) an hour ago"))).toBe("down");
    expect(stack(box("exited", "Exited (0)"), box("exited", "Exited (0) x"))).toBe("down");
    // One that somebody stopped by itself is no crash.
    const off = box("exited", "Exited (143) an hour ago", { id: "off" });
    expect(containersLive([box("running", "Up"), off], "s", "compose", ["off"])).toBe("up");
    expect(containersLive([off], "s", "compose", ["off"])).toBe("down");
  });

  test("what Swarm left behind when it replaced a container doesn't count", () => {
    const task = { name: "shop_web.1.q8f2v0y3m5n7p9r1t3u5w7x9z" };
    expect(isSwarmTask({ labels: {}, ...task })).toBe(true);
    expect(isSwarmTask({ labels: {}, name: "shop-web.example-abc123" })).toBe(false);
    const old = box("exited", "Exited (143) 2 hours ago", task);
    expect(containersLive([old, box("running", "Up 2 hours", task)], "s", "compose")).toBe("up");
    expect(containersLive([old], "s", "compose")).toBe("down");
  });
});

describe("what ran lately", () => {
  test("a container stopped by its server going down still counts for a minute; one replaced doesn't", () => {
    const ran = new RanLately();
    const names = (list: { name: string }[]) => list.map((item) => item.name).sort();
    const web = (state: string) => box(state, "", { id: "web", name: "web" });
    const old = box("running", "Up", { id: "old", name: "old" });
    const mine = box("running", "Up", { id: "mine", name: "mine", labels: {} });
    expect(names(ran.report("t", [web("running"), old, mine], 0))).toEqual(["old", "web"]);
    expect(names(ran.report("t", [web("exited")], 5_000))).toEqual(["web"]);
    expect(names(ran.report("t", [web("exited")], RAN_KEPT_MS))).toEqual(["web"]);
    expect(names(ran.report("t", [web("exited")], RAN_KEPT_MS + 1))).toEqual([]);
    ran.report("t", [web("running")], RAN_KEPT_MS + 2);
    ran.forget("t");
    expect(ran.report("t", [web("exited")], RAN_KEPT_MS + 3)).toEqual([]);
  });

  test("one Nearzero stopped itself doesn't, not even in a report from just before", () => {
    const ran = new RanLately();
    const web = (state: string) => box(state, "", { id: "web", name: "web" });
    expect(ran.report("t", [web("running")], 0)).toHaveLength(1);
    ran.stopped("t", "web", 1_000);
    expect(ran.report("t", [web("running")], 1_500)).toEqual([]);
    expect(ran.report("t", [web("exited")], 2_000)).toEqual([]);
    ran.started("web");
    expect(ran.report("t", [web("running")], 3_000)).toHaveLength(1);
  });
});

describe("what a page is told", () => {
  let harness: Harness;
  let owner: Browser;
  let runner: FakeRunner;
  let serverId: string;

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
    runner?.disconnect();
    await harness.reset();
    await truncating(() =>
      sql`truncate ssh_key, server, runner, server_restart, deployment, project, job cascade`.execute(
        harness.test.db,
      ),
    );
    owner = await setUpNamedOwner(harness);
    serverId = await addServer(harness, owner, "Norwood");
    runner = await FakeRunner.connect(harness.test.db, harness.services.runners, serverId);
  }, 30_000);

  afterEach(() => {
    setSystemTime();
  });

  async function running(name: string, status = "running") {
    const { environments } = await makeProject(owner, `Shop ${name}`);
    const environment = environments.development as string;
    const created = await makeService(owner, environment, {
      kind: "application",
      name,
      settings: { servicePort: 3000 },
    });
    await harness.test.db
      .updateTable("service")
      .set({ server_id: serverId, status: status as never })
      .where("id", "=", created.service.id)
      .execute();
    return { id: created.service.id as string, environment };
  }

  function container(serviceId: string) {
    const id = Bun.hash(serviceId).toString(16).padStart(16, "0").repeat(4).slice(0, 64);
    const item = {
      id,
      name: `app-${id.slice(0, 6)}`,
      image: "app:1",
      labels: of(serviceId),
      env: {},
      state: "running" as "running" | "exited",
      exitCode: 0,
      startedAt: new Date().toISOString(),
      restartCount: 0,
      output: "",
      ports: [],
      files: [],
      createdAt: Date.now(),
    };
    runner.containers.set(id, item);
    return item;
  }

  const ask = async (browser: Browser, ...ids: string[]) =>
    (await browser.get(`/services/status?ids=${ids.join(",")}`)).body.services as {
      id: string;
      status: string;
      live: string | null;
    }[];

  test("it goes down, is started, its server restarts and goes away", async () => {
    const web = await running("Web");
    // Its server hasn't reported yet: nothing is known beyond its status.
    expect(await ask(owner, web.id)).toEqual([{ id: web.id, status: "running", live: null }]);
    const box = container(web.id);
    await runner.sendState();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "up" }]);
    box.state = "exited";
    await runner.sendState();
    expect(await ask(owner, web.id)).toMatchObject([{ status: "running", live: "down" }]);
    // Its own page and the project's say the same.
    expect((await owner.get(`/services/${web.id}`)).body.service).toMatchObject({ live: "down" });
    const list = await owner.get(`/environments/${web.environment}/services`);
    expect(list.body.services).toMatchObject([{ id: web.id, live: "down" }]);

    await harness.test.db
      .insertInto("server_restart")
      .values({ target: serverId, step: "waiting", containers: "[]" })
      .execute();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "restarting" }]);
    await harness.test.db.updateTable("server_restart").set({ step: "checking" }).execute();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "starting" }]);
    box.state = "running";
    await runner.sendState();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "up" }]);
    await harness.test.db.updateTable("server_restart").set({ state: "succeeded" }).execute();

    runner.disconnect();
    await Bun.sleep(50);
    // A moment away is no outage: runners reconnect by themselves.
    expect(await ask(owner, web.id)).toMatchObject([{ live: null }]);
    const away = new Date(Date.now() - OFFLINE_AFTER_MS - 1_000);
    await harness.test.db
      .updateTable("runner")
      .set({ disconnected_at: away, last_seen_at: away })
      .execute();
    // Nor is it while Nearzero itself has just started.
    expect(await ask(owner, web.id)).toMatchObject([{ live: null }]);
    setSystemTime(new Date(Date.now() + OFFLINE_AFTER_MS + 1_000));
    expect(await ask(owner, web.id)).toMatchObject([{ live: "offline" }]);
  });

  test("right after a Start it is starting, whatever its server said last", async () => {
    const web = await running("Web");
    const box = container(web.id);
    const deployment = crypto.randomUUID();
    box.labels = { ...of(web.id), [NEARZERO_LABELS.deployment]: deployment } as never;
    box.state = "exited";
    const row = await harness.test.db
      .selectFrom("service")
      .select(["workspace_id", "project_id", "environment_id"])
      .where("id", "=", web.id)
      .executeTakeFirstOrThrow();
    await harness.test.db
      .insertInto("deployment")
      .values({
        ...row,
        id: deployment,
        service_id: web.id,
        service_kind: "application",
        service_name: "Web",
        app_name: "web",
        project_name: "Shop",
        environment_name: "development",
        server_name: "Norwood",
        status: "active",
        trigger: "manual",
      } as never)
      .execute();
    await runner.sendState();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "down" }]);
    expect((await owner.post(`/services/${web.id}/start`, {})).status).toBe(200);
    expect(await ask(owner, web.id)).toMatchObject([{ status: "running", live: "starting" }]);
    await runner.sendState();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "up" }]);
    // Its server never says more: after a while its last word counts.
    box.state = "exited";
    await runner.sendState();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "down" }]);

    // While it is started or stopped, its containers coming and going are no news.
    let done = () => {};
    const going = whileHandled(web.id, () => new Promise<void>((resolve) => (done = resolve)));
    expect(await ask(owner, web.id)).toMatchObject([{ live: null }]);
    done();
    await going;
  });

  test("with Docker down its services are too, whatever was seen last", async () => {
    const web = await running("Web");
    container(web.id);
    await runner.sendState();
    expect(await ask(owner, web.id)).toMatchObject([{ live: "up" }]);
    const state = harness.services.runners.state(serverId);
    if (state) state.checks.docker = false;
    expect(await ask(owner, web.id)).toMatchObject([{ live: "down" }]);
  });

  test("work sent right after Nearzero cut a runner off itself waits for it to come back", async () => {
    const { runners } = harness.services;
    expect(runners.disconnect(serverId)).toBe(true);
    expect(runners.isOnline(serverId)).toBe(false);
    // It comes back a moment later, as runners told to reconnect do.
    const back = Bun.sleep(300).then(() => runner.reconnect());
    await runners.command(serverId, "container.list", {});
    await back;
    expect(runner.commandsOf("container.list")).toHaveLength(1);

    // One that went away by itself is said to be offline at once.
    runner.disconnect();
    const asked = Date.now();
    await expect(runners.command(serverId, "container.list", {})).rejects.toThrow(/connected/);
    expect(Date.now() - asked).toBeLessThan(2_000);
  });

  test("one that was stopped, or is being deployed, is what its status says", async () => {
    const off = await running("Off", "stopped");
    const busy = await running("Busy", "deploying");
    await runner.sendState();
    const answer = await ask(owner, off.id, busy.id);
    expect(new Map(answer.map((item) => [item.status, item.live]))).toEqual(
      new Map([
        ["stopped", null],
        ["deploying", null],
      ]),
    );
  });

  test("only for services the reader was given, and only for real ids", async () => {
    const web = await running("Web");
    const secret = await running("Secret");
    container(web.id);
    container(secret.id);
    await runner.sendState();
    const policy = await owner.post("/workspace/policies", {
      name: "Web only",
      description: "",
      capabilities: [],
      scope: { serviceIds: [web.id] },
    });
    const member = await addMemberThroughInvitation(harness, owner, "mia@example.com", {
      policyIds: [policy.body.policy.id],
    });
    expect((await ask(member, web.id, secret.id)).map((item) => item.id)).toEqual([web.id]);
    expect(await ask(owner)).toEqual([]);
    expect(await ask(owner, "nope", "1' or '1'='1")).toEqual([]);
  });
});
