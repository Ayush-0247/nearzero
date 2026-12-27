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
import {
  BEFORE_COMMAND_APPS_ONLY,
  BEFORE_COMMAND_NOT_ON_ROLLBACK,
  BEFORE_DEPLOY_LABEL,
} from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { beforeDeploy, commandStart, exitReason } from "../src/deploys/before-deploy.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { readAppSettings } from "../src/service-runtime/app-settings.ts";
import { appDefinitionFingerprint } from "../src/service-runtime/host-mounts.ts";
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
 * An application's command before going live (spec 54), against the fake runner: when it runs and
 * when it doesn't, in what container, what a failure, a cancel, the time limit and a restart of
 * Nearzero leave behind, and what its log never shows.
 */

setDefaultTimeout(60_000);

const COMMAND = "npm run migrate";
const defaults = { ...beforeDeploy };

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;
let stopBeats: () => void;

beforeAll(async () => {
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  stopBeats = runner.keepAlive();
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
});

afterAll(async () => {
  stopBeats();
  h.services.runners.stop();
  await h.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, project, notification_outbox cascade`.execute(
    h.test.db,
  );
  runner.containers.clear();
  runner.images.clear();
  runner.volumes.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  runner.beforeCommand = { exitCode: 0, output: ["migrated\n"] };
  Object.assign(beforeDeploy, defaults, { pollMs: 10 });
  owner = await setUpNamedOwner(h);
});

afterEach(() => {
  runner.releaseCommands();
  runner.commandCreate = null;
  Object.assign(beforeDeploy, defaults);
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function eventually(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

async function app(command = COMMAND, more: Record<string, unknown> = {}) {
  const { environments } = await makeProject(owner, "Shop");
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name: "web",
    settings: { servicePort: 3000, ...more },
  });
  const id = created.service.id as string;
  await owner.put(`/services/${id}/source`, {
    type: "git",
    url: "https://git.example.test/acme/web.git",
    branch: "main",
  });
  const saved = await owner.patch(`/services/${id}/deploy-settings`, {
    stabilitySeconds: 0,
    ...(command ? { beforeCommand: command } : {}),
  });
  expect(saved.status).toBe(200);
  return id;
}

async function start(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  return reply.body.deployment.id as string;
}

async function deploy(serviceId: string) {
  const id = await start(serviceId);
  await runJobs();
  return id;
}

async function statusOf(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}`)).body.deployment.status;
}

async function logOf(id: string): Promise<string> {
  return (await owner.get(`/deployments/${id}/log?lines=all`)).body.text as string;
}

/** The commands that created a container for the command, in order. */
function runs() {
  return runner.commands.filter(
    ({ kind, params }) =>
      kind === "container.create" &&
      (params.labels as Record<string, string>)[BEFORE_DEPLOY_LABEL] !== undefined,
  );
}

const leftovers = () =>
  [...runner.containers.values()].filter((item) => item.labels[BEFORE_DEPLOY_LABEL]);
const serving = () =>
  [...runner.containers.values()].filter(
    (item) => item.state === "running" && !item.labels[BEFORE_DEPLOY_LABEL],
  );

describe("a command before going live (spec 54)", () => {
  test("runs once per deploy in the new version's image, before the version starts", async () => {
    const id = await app();
    const mounted = await owner.put(`/services/${id}/mounts`, {
      mounts: [{ type: "volume", name: "data", containerPath: "/srv/data" }],
    });
    expect(mounted.status).toBe(200);
    await owner.put(`/services/${id}/variables`, { text: "DATABASE_URL=postgres://db/shop\n" });
    const first = await deploy(id);
    expect(await statusOf(first)).toBe("active");
    expect(runs()).toHaveLength(1);

    const created = runner.commands.filter(({ kind }) => kind === "container.create");
    const [command, version] = created.map(({ params }) => params) as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(created).toHaveLength(2);
    expect(command.name).toBe(`${version.name}-before`);
    expect(command.image).toBe(version.image as string);
    expect(command.env).toEqual(version.env as Record<string, string>);
    expect((command.env as Record<string, string>).DATABASE_URL).toBe("postgres://db/shop");
    expect(command.mounts).toEqual(version.mounts as unknown[]);
    expect(command.mounts).toHaveLength(1);
    expect(command.network).toBe("nearzero-edge");
    expect(command.restartPolicy).toBe("no");
    expect(command.ports).toBeUndefined();
    expect(command.networkAliases).toBeUndefined();
    expect(command.entrypoint).toEqual(["/bin/sh", "-c"]);
    expect(command.command).toEqual([COMMAND]);
    // Nothing ever takes it for the app.
    expect(command.labels).toEqual({
      "dev.nearzero.service": "",
      "dev.nearzero.deployment": "",
      [BEFORE_DEPLOY_LABEL]: id,
    });

    const log = await logOf(first);
    expect(log).toContain(`Running the command before going live: ${COMMAND}`);
    expect(log).toContain("migrated");
    expect(log).toContain("The command before going live finished in 1 second.");
    expect(log.indexOf("finished in 1 second")).toBeLessThan(log.indexOf("Starting"));
    expect(leftovers()).toHaveLength(0);

    await deploy(id);
    expect(runs()).toHaveLength(2);
  });

  test("a failure stops the deploy; the running version is never stopped, with ports too", async () => {
    const id = await app();
    const published = await owner.put(`/services/${id}/ports`, {
      ports: [{ containerPort: 53, publishedPort: 5353, protocol: "udp", mode: "host" }],
    });
    expect(published.status).toBe(200);
    const first = await deploy(id);
    expect(await statusOf(first)).toBe("active");
    const [before] = serving() as [FakeContainer];
    // A version that publishes ports is stopped before the next one starts, so order matters.
    expect(before.ports).toHaveLength(1);
    const routes = JSON.stringify([...runner.routes]);
    runner.commands.length = 0;
    runner.beforeCommand = { exitCode: 1, output: ["column exists\n"] };

    const second = await deploy(id);
    expect(await statusOf(second)).toBe("failed");
    expect(await statusOf(first)).toBe("active");
    expect(serving().map((item) => item.id)).toEqual([before.id]);
    expect(
      runner.commands.some(
        ({ kind, params }) =>
          ["container.stop", "container.remove"].includes(kind) && params.id === before.id,
      ),
    ).toBe(false);
    expect(JSON.stringify([...runner.routes])).toBe(routes);
    expect(leftovers()).toHaveLength(0);
    const log = await logOf(second);
    expect(log).toContain("column exists");
    expect(log).toContain("The command before going live exited with code 1.");
    expect(log).toContain("The running version wasn't changed.");
  });

  test("the values of variables never reach the log, also when printed in two parts", async () => {
    const id = await app();
    await owner.put(`/services/${id}/variables`, {
      text: "API_KEY=supersecretvalue\nDATABASE_URL=postgres://app:hunter22@db/shop\n",
    });
    runner.beforeCommand = {
      exitCode: 0,
      output: ["key super", "secretvalue\n", "\u001b[31mpostgres://x:pw@db/", "y\u001b[0m\nlast"],
    };
    const log = await logOf(await deploy(id));
    expect(log).not.toContain("supersecretvalue");
    expect(log).not.toContain("secretvalue");
    expect(log).toContain("key [redacted]");
    expect(log).toContain("postgres://[credentials-redacted]@db/y");
    expect(log).not.toContain("\u001b[31m");
    expect(log).toContain("last");
  });

  test("Reload and a rollback don't run it, and a rollback says so", async () => {
    const id = await app();
    runner.headCommit = "a".repeat(40);
    const first = await deploy(id);
    runner.headCommit = "b".repeat(40);
    await deploy(id);
    expect(runs()).toHaveLength(2);
    const reload = await owner.post(`/services/${id}/reload`, {});
    expect(reload.status).toBeLessThan(300);
    await runJobs();
    expect(runs()).toHaveLength(2);
    const back = await owner.post(`/deployments/${first}/rollback`, {});
    expect(back.status).toBe(202);
    await runJobs();
    expect(await statusOf(back.body.deployment.id)).toBe("active");
    expect(runs()).toHaveLength(2);
    expect(await logOf(back.body.deployment.id)).toContain(BEFORE_COMMAND_NOT_ON_ROLLBACK);
  });

  test("cancelling the deploy stops it and leaves the old version serving", async () => {
    const id = await app();
    const first = await deploy(id);
    runner.holdCommands();
    const second = await start(id);
    const running = worker.runOnce();
    await eventually("the command", () => leftovers().length === 1);
    const asked = await owner.post(`/deployments/${second}/cancel`, {});
    expect(asked.body.stopping).toBe(true);
    await running;
    expect(await statusOf(second)).toBe("cancelled");
    expect(await statusOf(first)).toBe("active");
    expect(serving()).toHaveLength(1);
    expect(leftovers()).toHaveLength(0);
  });

  test("one that never ends is stopped at the limit, and the deploy fails", async () => {
    const id = await app();
    runner.holdCommands();
    beforeDeploy.limitMs = 300;
    const failed = await deploy(id);
    expect(await statusOf(failed)).toBe("failed");
    expect(await logOf(failed)).toContain("so it was stopped.");
    expect(leftovers()).toHaveLength(0);
  });

  test("one still running from before Nearzero restarted is waited for, then run again", async () => {
    const id = await app();
    await deploy(id);
    runner.holdCommands();
    const left: FakeContainer = {
      ...(serving()[0] as FakeContainer),
      id: "left0000000",
      name: "left-before",
      labels: { [BEFORE_DEPLOY_LABEL]: id },
    };
    runner.containers.set(left.id, left);
    runner.runCommand(left);
    runner.commands.length = 0;
    const second = await start(id);
    const running = worker.runOnce();
    await eventually("the wait", () =>
      runner.commands.some(
        ({ kind, params }) => kind === "container.inspect" && params.id === left.id,
      ),
    );
    await Bun.sleep(60);
    expect(runs()).toHaveLength(0);
    expect(left.state).toBe("running");
    runner.releaseCommands();
    await running;
    await runJobs();
    expect(await statusOf(second)).toBe("active");
    expect(runs()).toHaveLength(1);
    expect(leftovers()).toHaveLength(0);
    expect(await logOf(second)).toContain("still running from before Nearzero restarted");
  });

  /** A command's container that Nearzero left, running or not. */
  async function leftBehind(id: string, state: "running" | "exited") {
    const left: FakeContainer = {
      ...(serving()[0] as FakeContainer),
      id: "left0000000",
      name: "left-before",
      state,
      labels: { [BEFORE_DEPLOY_LABEL]: id },
    };
    runner.containers.set(left.id, left);
    if (state === "running") runner.runCommand(left);
    return left;
  }

  test("cancelling a deploy that waits for one from before a restart stops that one", async () => {
    const id = await app();
    const first = await deploy(id);
    runner.holdCommands();
    const left = await leftBehind(id, "running");
    runner.commands.length = 0;
    const second = await start(id);
    const running = worker.runOnce();
    await eventually("the wait", () =>
      runner.commands.some(
        ({ kind, params }) => kind === "container.inspect" && params.id === left.id,
      ),
    );
    await owner.post(`/deployments/${second}/cancel`, {});
    await running;
    expect(await statusOf(second)).toBe("cancelled");
    expect(await statusOf(first)).toBe("active");
    expect(left.state).toBe("exited");
    expect(leftovers()).toHaveLength(0);
    expect(runs()).toHaveLength(0);
    expect(serving()).toHaveLength(1);
  });

  test("cancelling while its container is being made leaves none behind", async () => {
    const id = await app();
    await deploy(id);
    let made = () => {};
    runner.commandCreate = new Promise((resolve) => {
      made = resolve;
    });
    const before = runs().length;
    const second = await start(id);
    const running = worker.runOnce();
    await eventually("the container", () => runs().length === before + 1);
    await owner.post(`/deployments/${second}/cancel`, {});
    await Bun.sleep(50);
    made();
    await running;
    expect(await statusOf(second)).toBe("cancelled");
    expect(leftovers()).toHaveLength(0);
    expect(serving()).toHaveLength(1);
  });

  test("the next deploy of any kind removes one a stopped Nearzero left", async () => {
    const id = await app();
    runner.headCommit = "a".repeat(40);
    const first = await deploy(id);
    await leftBehind(id, "exited");
    await owner.post(`/services/${id}/reload`, {});
    await runJobs();
    expect(leftovers()).toHaveLength(0);
    // A Reload waits for one that still runs, like any other deploy.
    runner.holdCommands();
    const left = await leftBehind(id, "running");
    await owner.post(`/services/${id}/reload`, {});
    const running = worker.runOnce();
    await Bun.sleep(200);
    expect(left.state).toBe("running");
    runner.releaseCommands();
    await running;
    await runJobs();
    expect(leftovers()).toHaveLength(0);
    // Also once the app has no such command any more, and on a rollback.
    await owner.patch(`/services/${id}/deploy-settings`, { beforeCommand: "" });
    runner.headCommit = "b".repeat(40);
    await leftBehind(id, "exited");
    await deploy(id);
    expect(leftovers()).toHaveLength(0);
    await leftBehind(id, "exited");
    await owner.post(`/deployments/${first}/rollback`, {});
    await runJobs();
    expect(leftovers()).toHaveLength(0);
    expect(serving()).toHaveLength(1);
  });

  test("a deploy cut off by a restart waits for its server's runner to be back", async () => {
    const id = await app();
    await deploy(id);
    const second = await start(id);
    const job = await h.test.db
      .selectFrom("job")
      .select("id")
      .where(sql<string>`payload->>'deploymentId'`, "=", second)
      .executeTakeFirstOrThrow();
    await h.test.db.updateTable("job").set({ attempts: 1 }).where("id", "=", job.id).execute();
    await h.test.db
      .updateTable("deployment")
      .set({ status: "building", started_at: new Date(), job_id: job.id })
      .where("id", "=", second)
      .execute();
    runner.disconnect();
    const running = worker.runOnce();
    await Bun.sleep(400);
    expect(await statusOf(second)).toBe("building");
    await runner.reconnect();
    await running;
    await runJobs();
    expect(await statusOf(second)).toBe("active");
    expect(await logOf(second)).toContain("Nearzero stopped during this deploy");
  });

  test("a start that fails for another reason than a missing shell says that reason", async () => {
    const id = await app();
    await deploy(id);
    runner.extraHandlers.set("container.start", async () => {
      throw new Error('error mounting "/srv/a" to rootfs at "/a": no such file or directory');
    });
    try {
      const failed = await deploy(id);
      const log = await logOf(failed);
      expect(log).toContain('couldn\'t start: error mounting "/srv/a"');
      expect(log).not.toContain("has no shell");
      expect(leftovers()).toHaveLength(0);
    } finally {
      runner.extraHandlers.delete("container.start");
    }
  });

  test("without one, a deploy creates no other container", async () => {
    const id = await app("");
    expect(await statusOf(await deploy(id))).toBe("active");
    expect(runner.commands.filter(({ kind }) => kind === "container.create")).toHaveLength(1);
    expect(runner.commands.some(({ params }) => String(params.name).endsWith("-before"))).toBe(
      false,
    );
  });

  test("deleting the app removes one a stopped Nearzero left", async () => {
    const id = await app();
    await deploy(id);
    runner.containers.set("left0000000", {
      ...(serving()[0] as FakeContainer),
      id: "left0000000",
      name: "left-before",
      labels: { [BEFORE_DEPLOY_LABEL]: id },
    });
    expect(leftovers()).toHaveLength(1);
    const deleted = await owner.post(`/services/${id}/delete`, { confirm: "web" });
    expect(deleted.status).toBeLessThan(300);
    await runJobs();
    expect(leftovers()).toHaveLength(0);
    expect(serving()).toHaveLength(0);
  });
});

describe("saving it", () => {
  const settingsOf = async (id: string) =>
    (await owner.get(`/services/${id}`)).body.service.settings as Record<string, unknown>;

  test("one line; an empty one removes it; other deploy settings leave it alone", async () => {
    const id = await app(`  ${COMMAND}  `);
    const patch = (body: unknown) => owner.patch(`/services/${id}/deploy-settings`, body);
    const command = async () => readAppSettings(await settingsOf(id)).deploy.beforeCommand;
    expect(await command()).toBe(COMMAND);
    expect((await patch({ cleanCache: true })).status).toBe(200);
    expect(await command()).toBe(COMMAND);
    expect((await patch({ beforeCommand: "a\nb" })).status).toBe(400);
    expect((await patch({ beforeCommand: "x".repeat(2001) })).status).toBe(400);
    expect(await command()).toBe(COMMAND);
    expect((await patch({ beforeCommand: "" })).status).toBe(200);
    expect(await command()).toBe("");
  });

  test("the audit log says one was set, never what it is", async () => {
    const id = await app();
    const rows = await h.test.db
      .selectFrom("audit_event")
      .selectAll()
      .where("target_id", "=", id)
      .execute();
    expect(JSON.stringify(rows)).not.toContain(COMMAND);
    expect(JSON.stringify(rows)).toContain("beforeCommand");
  });

  test("Compose is refused, with what to do instead", async () => {
    const { environments } = await makeProject(owner, "Stack");
    const created = await makeService(owner, environments.development as string, {
      kind: "compose",
      name: "stack",
    });
    const reply = await owner.patch(`/services/${created.service.id}/deploy-settings`, {
      beforeCommand: COMMAND,
    });
    expect(reply.status).toBe(409);
    expect(reply.body.error.message).toBe(BEFORE_COMMAND_APPS_ONLY);
  });

  test("an approval on the Nearzero host covers it, and stays valid while there is none", () => {
    const approval = (deploy: Record<string, unknown>) =>
      appDefinitionFingerprint({
        settings: readAppSettings({
          mounts: [{ type: "bind", id: "bindmount1", hostPath: "/srv/a", containerPath: "/a" }],
          deploy,
        }),
        files: {},
        runtime: { ok: true, values: {} },
        build: { ok: true, values: {} },
      });
    const plain = approval({});
    expect(approval({ beforeCommand: "" })).toBe(plain);
    expect(approval({ beforeCommand: COMMAND })).not.toBe(plain);
    expect(approval({ beforeCommand: "other" })).not.toBe(approval({ beforeCommand: COMMAND }));
  });
});

describe("how it is started, and what its end means", () => {
  test("each builder's programs are found", () => {
    for (const builder of ["dockerfile", "image", "railpack", "static"]) {
      expect(commandStart(builder, COMMAND)).toEqual({
        entrypoint: ["/bin/sh", "-c"],
        command: [COMMAND],
      });
    }
    for (const builder of ["heroku", "paketo"]) {
      expect(commandStart(builder, COMMAND)).toEqual({
        entrypoint: ["/cnb/lifecycle/launcher"],
        command: ["--", "/bin/sh", "-c", COMMAND],
      });
    }
    const nixpacks = commandStart("nixpacks", COMMAND);
    expect(nixpacks.entrypoint).toEqual(["/bin/sh", "-c"]);
    expect(nixpacks.command[0]).toContain("exec /bin/bash -l -c");
    expect(nixpacks.command[1]).toBe(COMMAND);
  });

  test("the reason names what usually causes it", () => {
    expect(exitReason({ exitCode: 137, oomKilled: true })).toContain("ran out of memory");
    expect(exitReason({ exitCode: 127, oomKilled: false })).toContain("isn't in this version's");
    expect(exitReason({ exitCode: 126, oomKilled: false })).toContain("can't be run");
    expect(exitReason({ exitCode: 3, oomKilled: false })).toBe(
      "The command before going live exited with code 3.",
    );
  });
});
