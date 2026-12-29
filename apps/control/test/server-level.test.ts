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
import { readFile } from "node:fs/promises";
import { type ServerAccess, serverCommandSchemas, taskCommandSchemas } from "@nearzero/shared";
import { restartScripts } from "@nearzero/shared/server-scripts";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { DeferJob } from "../src/jobs/definition.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { HOST_TARGET } from "../src/runners/hub.ts";
import { levelOf } from "../src/runners/level.ts";
import { securityCheckJob, securityRunJob } from "../src/server-setup/security-updates.ts";
import { restartTimes, serverRestartJob } from "../src/server-setup/server-restart.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
  truncating,
} from "./support/harness.ts";
import { addServer } from "./support/projects.ts";

/**
 * A server that only lets Nearzero manage apps (spec 65.4), as the control plane treats it: it
 * keeps what the runner says and offers no way to change it, sends no script of its own there,
 * and refuses what the runner would refuse before it asks. The runner's side is in runner/test.
 */

setDefaultTimeout(60_000);

let harness: Harness;
let owner: Browser;
const runners: FakeRunner[] = [];
const usual = { ...restartTimes };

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
  for (const runner of runners.splice(0)) runner.disconnect();
  await harness.reset();
  await truncating(() =>
    sql`truncate server, runner, server_restart, security_updates, job cascade`.execute(
      harness.test.db,
    ),
  );
  Object.assign(restartTimes, usual, { aloneMs: 0, steadyMs: 0, againMs: [0, 0] });
  owner = await setUpNamedOwner(harness);
}, 30_000);

afterEach(() => {
  Object.assign(restartTimes, usual);
});

async function serverWith(access: ServerAccess | undefined, name = "Norwood") {
  const id = await addServer(harness, owner, name);
  const runner = await FakeRunner.connect(harness.test.db, harness.services.runners, id);
  runners.push(runner);
  runner.disconnect();
  runner.access = access;
  await runner.reconnect();
  return { id, runner };
}

async function run(
  definition: { kind: string; run: (payload: never, context: never) => Promise<unknown> },
  payload: unknown,
): Promise<"more" | "ended"> {
  try {
    await definition.run(
      payload as never,
      {
        db: harness.test.db,
        log: silentLogger,
        signal: new AbortController().signal,
        job: { id: 0, kind: definition.kind, payload: {}, attempt: 1, maxAttempts: 10 },
      } as never,
    );
    return "ended";
  } catch (error) {
    if (error instanceof DeferJob) return "more";
    throw error;
  }
}

const SCHEMAS = { ...serverCommandSchemas, ...taskCommandSchemas };
const sent = (runner: FakeRunner, kind: keyof typeof SCHEMAS) =>
  runner.commandsOf(kind).map((command) => {
    // What the real runner would check first.
    expect(SCHEMAS[kind].safeParse(command.params).success).toBe(true);
    return command.params as Record<string, unknown>;
  });

describe("what a server lets Nearzero do", () => {
  test("is what its runner last said, on its page, and full while it never said", async () => {
    const { id, runner } = await serverWith(undefined);
    const shown = async () => (await owner.get(`/servers/${id}`)).body.server.runner.access;
    expect(await shown()).toBeNull();
    expect(await levelOf(harness.test.db, id)).toBe("full");
    runner.access = "apps";
    runner.disconnect();
    await runner.reconnect();
    expect(await shown()).toBe("apps");
    // Kept while it is away.
    runner.disconnect();
    expect(await shown()).toBe("apps");
    expect(await levelOf(harness.test.db, id)).toBe("apps");
    expect(await levelOf(harness.test.db, HOST_TARGET)).toBe("full");
  });

  test("can't be changed from Nearzero: nothing here writes it but the runner's own words", async () => {
    const { id } = await serverWith("apps");
    await owner.patch(`/servers/${id}`, { access: "full", runner: { access: "full" } });
    expect(await levelOf(harness.test.db, id)).toBe("apps");
    const source = new URL("../src/", import.meta.url).pathname;
    const files = [...new Bun.Glob("**/*.ts").scanSync(source)];
    const writers: string[] = [];
    for (const file of files) {
      const text = await readFile(source + file, "utf8");
      if (/\baccess: (null|hello\.access|message\.access)/.test(text)) writers.push(file);
    }
    expect(writers.sort()).toEqual(["runners/credentials.ts", "runners/hub.ts"]);
  });
});

describe("on a server with Apps only", () => {
  test("a task on the server is refused before anything is sent, with the way to allow it", async () => {
    const { id, runner } = await serverWith("apps");
    const answer = await owner.post("/tasks", {
      name: "Clean up",
      cron: "0 3 * * *",
      timeZone: "UTC",
      shell: "bash",
      place: "server",
      serverId: id,
      script: "rm -r /tmp/x",
    });
    expect(answer.status).toBe(409);
    expect(answer.body.error.message).toBe(
      "This server only lets Nearzero manage apps, so Nearzero can't run commands on the server itself. To allow it, run this on the server: sudo /usr/local/bin/nearzero-runner allow full",
    );
    expect(runner.commandsOf("task.check")).toEqual([]);
  });

  test("a task from before can be switched off, renamed and deleted, and nothing starts it", async () => {
    const { id, runner } = await serverWith("full");
    runner.extraHandlers.set("task.check", async () => ({ ok: true, output: "" }));
    const made = await owner.post("/tasks", {
      name: "Clean up",
      cron: "0 3 * * *",
      timeZone: "UTC",
      shell: "bash",
      place: "server",
      serverId: id,
      script: "true",
    });
    expect(made.status).toBeLessThan(300);
    const task = `/tasks/${made.body.task.id}`;
    runner.access = "apps";
    runner.disconnect();
    await runner.reconnect();
    const refused = [
      await owner.patch(task, { script: "rm -r /tmp/x" }),
      await owner.post(`${task}/run`, {}),
    ];
    const renamed = await owner.patch(task, { name: "Old clean up" });
    expect(renamed.status).toBe(200);
    const off = await owner.patch(task, { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.task).toMatchObject({ name: "Old clean up", enabled: false });
    refused.push(await owner.patch(task, { enabled: true }));
    for (const answer of refused) {
      expect(answer.status).toBe(409);
      expect(answer.body.error.message).toContain("nearzero-runner allow full");
    }
    expect((await owner.delete(task)).status).toBeLessThan(300);
  });

  test("its terminal doesn't open", async () => {
    const { id } = await serverWith("apps");
    const headers = new Headers({ upgrade: "websocket", connection: "Upgrade" });
    headers.set("cookie", [...owner.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    let opened = false;
    const answer = await harness.app.request(`/api/v1/servers/${id}/terminal`, { headers }, {
      peerAddress: "127.0.0.1",
      upgrade: () => {
        opened = true;
        return true;
      },
    } as never);
    expect(answer.status).toBe(409);
    expect(((await answer.json()) as { error: { message: string } }).error.message).toContain(
      "can't open its terminal",
    );
    expect(opened).toBe(false);
  });

  for (const access of ["apps", "full"] as const) {
    test(`security updates and restarts work with "${access}"`, async () => {
      const { id, runner } = await serverWith(access);
      const log = async (_: unknown, write: (text: string) => void) => {
        write("::nz::done\n");
        return { exitCode: 0, timedOut: false };
      };
      runner.extraHandlers.set("server.security-updates", log);
      runner.extraHandlers.set("task.run", async (params, write) => {
        if (params.script === restartScripts.prepare) write("::nz::boot boot-1\n");
        if (params.script === restartScripts.restart) write("::nz::restarting\n");
        return log(params, write);
      });
      runner.extraHandlers.set("server.restart", async (params, write) => {
        write(params.step === "restart" ? "::nz::restarting\n" : "::nz::boot boot-1\n");
        return { exitCode: 0, timedOut: false };
      });
      const payload = () => ({ target: id, runId: crypto.randomUUID() });
      await run(securityCheckJob(harness.services), { ...payload(), fresh: true });
      await run(securityRunJob(harness.services), payload());
      expect((await owner.post(`/servers/${id}/restart`, {})).status).toBeLessThan(300);
      const row = await harness.test.db
        .selectFrom("server_restart")
        .select("id")
        .where("target", "=", id)
        .executeTakeFirstOrThrow();
      for (let n = 0; n < 4; n++) {
        await run(serverRestartJob(harness.services), { restartId: row.id });
      }
      const updates = sent(runner, "server.security-updates");
      const steps = sent(runner, "server.restart").map((params) => params.step);
      const scripts = sent(runner, "task.run");
      if (access === "apps") {
        // Never a script of the control plane's.
        expect(scripts).toEqual([]);
        expect(updates.map((params) => [params.mode, params.listsMaxAgeSeconds])).toEqual([
          ["enable", 600],
          ["update", 600],
        ]);
        expect(steps.slice(0, 2)).toEqual(["prepare", "restart"]);
      } else {
        expect(updates).toEqual([]);
        expect(steps).toEqual([]);
        expect(scripts.length).toBeGreaterThanOrEqual(4);
      }
    });
  }
});
