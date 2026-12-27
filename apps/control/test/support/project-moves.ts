import { afterAll, afterEach, beforeAll, beforeEach, expect } from "bun:test";
import { MOVING_REFUSAL } from "@nearzero/shared";
import { sql } from "kysely";
import { ObjectRegistry } from "../../src/access/objects.ts";
import { cutover } from "../../src/deploys/pipeline.ts";
import { requestDeploy } from "../../src/deploys/queue.ts";
import { createJobCatalog } from "../../src/jobs/catalog.ts";
import { JobQueue } from "../../src/jobs/queue.ts";
import { JobWorker } from "../../src/jobs/worker.ts";
import { silentLogger } from "../../src/log.ts";
import { moveTimes } from "../../src/project-moves/store.ts";
import { registerProjectObjects } from "../../src/projects/objects.ts";
import { registerServerObjects } from "../../src/servers/servers.ts";
import { privateKeyContext } from "../../src/ssh-keys/keys.ts";
import { FakeData } from "./fake-data.ts";
import { FakeRunner } from "./fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
  truncating,
} from "./harness.ts";
import { addServer, makeProject, makeService, workspaceIdOf } from "./projects.ts";

/**
 * For the tests of moving a project to another workspace (spec 55): pretend servers whose volumes
 * and folders hold data, a shop with an app and a database on one of them, a second workspace
 * with a server of its own, and the job worker that carries out moves and deploys.
 */

const usual = { ...moveTimes };
const usualSwitch = cutover.routeSwitchMs;

export let h: Harness;
export let owner: Browser;
export let worker: JobWorker;
const machines: Machine[] = [];
const beats: (() => void)[] = [];

/** A server with its runner and what its volumes hold. */
export class Machine extends FakeData {
  constructor(
    readonly id: string,
    readonly name: string,
    runner: FakeRunner,
  ) {
    super(runner);
  }

  running(serviceId: string): number {
    return this.runner.serviceContainers(serviceId).filter((item) => item.state === "running")
      .length;
  }
}

export async function machineFor(browser: Browser, name: string): Promise<Machine> {
  const id = await addServer(h, browser, name);
  // The key is sealed for its workspace, as adding one does.
  const { ssh_key_id: keyId } = await h.test.db
    .selectFrom("server")
    .select("ssh_key_id")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  await h.test.db
    .updateTable("ssh_key")
    .set({
      private_key_sealed: h.services.secrets.seal(
        `key of ${name}`,
        privateKeyContext(await workspaceIdOf(browser), keyId),
      ),
    })
    .where("id", "=", keyId)
    .execute();
  const runner = await FakeRunner.connect(h.test.db, h.services.runners, id);
  beats.push(runner.keepAlive());
  const machine = new Machine(id, name, runner);
  machines.push(machine);
  return machine;
}

/** Sets the hooks of a test file; `h`, `owner` and `worker` are there in its tests. */
export function useMoves(): void {
  beforeAll(async () => {
    const objects = new ObjectRegistry();
    registerProjectObjects(objects);
    registerServerObjects(objects);
    h = await createHarness({ instanceEmail: INSTANCE_RESEND, extra: { objects } });
  }, 60_000);

  afterAll(async () => {
    h?.services.runners.stop();
    await h?.drop();
  });

  beforeEach(async () => {
    Object.assign(moveTimes, usual, { lookAgainMs: 20, pollMs: 20 });
    cutover.routeSwitchMs = 0;
    await h.reset();
    await truncating(() =>
      sql`truncate ssh_key, server, runner, server_setup_run, runner_update, deployment, router_route, project, project_move, project_move_item, notification_outbox, job cascade`.execute(
        h.test.db,
      ),
    );
    owner = await setUpNamedOwner(h);
    worker = new JobWorker({
      db: h.test.db,
      queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
      definitions: createJobCatalog(h.services).filter((job) =>
        ["project.move", "deploys.run", "deletion.remove-services"].includes(job.kind),
      ),
      log: silentLogger,
      pollIntervalMs: 20,
    });
    worker.start();
  }, 30_000);

  afterEach(async () => {
    await worker.stop({ graceMs: 1_000 });
    for (const stop of beats.splice(0)) stop();
    for (const machine of machines.splice(0)) machine.runner.disconnect();
    Object.assign(moveTimes, usual);
    cutover.routeSwitchMs = usualSwitch;
  });
}

export async function eventually<T>(
  what: string,
  look: () => Promise<T | null | undefined | false>,
) {
  for (let n = 0; n < 1000; n++) {
    const found = await look();
    if (found) return found;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

export interface Shop {
  projectId: string;
  environmentId: string;
  web: string;
  db: string;
  from: Machine;
  to: Machine;
  home: string;
  studio: string;
}

export const act = (workspaceId: string) => owner.post(`/workspaces/${workspaceId}/switch`);

/** An app with a volume and a Postgres, both running on a server of the first workspace. */
export async function shop(): Promise<Shop> {
  const home = await workspaceIdOf(owner);
  const from = await machineFor(owner, "old-1");
  const { projectId, environments } = await makeProject(owner, "Shop");
  const environmentId = environments.development as string;
  const web = (
    await makeService(owner, environmentId, {
      kind: "application",
      name: "web",
      serverId: from.id,
      settings: { servicePort: 3000 },
    })
  ).service.id as string;
  await owner.put(`/services/${web}/source`, {
    type: "git",
    url: "https://git.example.test/acme/web.git",
    branch: "main",
  });
  await owner.patch(`/services/${web}/deploy-settings`, { stabilitySeconds: 0 });
  const mounted = await owner.put(`/services/${web}/mounts`, {
    mounts: [{ type: "volume", name: "uploads", containerPath: "/srv/uploads" }],
  });
  expect(mounted.status).toBe(200);
  await owner.put(`/services/${web}/variables`, { text: "GREETING=hello\n" });
  const db = (
    await makeService(owner, environmentId, { kind: "postgres", name: "db", serverId: from.id })
  ).service.id as string;
  for (const id of [db, web]) {
    const reply = await owner.post(`/services/${id}/deployments`, {});
    expect(reply.status).toBe(202);
    await ended(reply.body.deployment.id);
    expect(from.running(id)).toBe(1);
  }
  for (const name of from.runner.volumes.keys()) {
    from.data.set(name, { text: `what ${name} holds`, moveId: null });
  }
  expect(from.data.size).toBe(2);
  const studio = (await owner.post("/workspaces", { name: "Studio" })).body.workspace.id as string;
  await act(studio);
  const to = await machineFor(owner, "new-1");
  await act(home);
  return { projectId, environmentId, web, db, from, to, home, studio };
}

export async function ended(deploymentId: string): Promise<string> {
  const row = await eventually("a deploy to end", async () => {
    const found = await h.test.db
      .selectFrom("deployment")
      .select(["status", "error"])
      .where("id", "=", deploymentId)
      .executeTakeFirst();
    return found && !["queued", "building"].includes(found.status) ? found : null;
  });
  if (row.error) throw new Error(row.error);
  return row.status;
}

export async function plan(s: Shop, choices: Record<string, unknown> = {}) {
  const reply = await owner.post(`/projects/${s.projectId}/move-plan`, {
    workspaceId: s.studio,
    ...choices,
  });
  if (reply.status !== 200) throw new Error(JSON.stringify(reply.body));
  return reply.body.plan;
}

export const copy = (s: Shop) => ({ servers: { [s.from.id]: { way: "copy", serverId: s.to.id } } });

export async function start(s: Shop, choices: Record<string, unknown>) {
  const { fingerprint } = await plan(s, choices);
  const reply = await owner.post(`/projects/${s.projectId}/move`, {
    workspaceId: s.studio,
    ...choices,
    fingerprint,
    confirm: "Shop",
  });
  if (reply.status !== 202) throw new Error(JSON.stringify(reply.body));
  return reply.body.move.id as string;
}

export const viewOf = async (id: string) => (await owner.get(`/project-moves/${id}`)).body.move;

export const over = (id: string) =>
  eventually("the move to end", async () => {
    const move = await viewOf(id);
    return move.state === "running" ? null : move;
  });

export const service = (id: string) =>
  h.test.db.selectFrom("service").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

/** A gate that holds copies until it is opened. */
export function gateOn(machine: Machine): () => void {
  let open = () => {};
  machine.gate = new Promise((resolve) => {
    open = () => {
      machine.gate = null;
      resolve();
    };
  });
  return open;
}

/** A push to the service's repository, as a provider's webhook reports it. */
export async function push(serviceId: string, commit: string): Promise<void> {
  const { workspace_id: workspaceId } = await service(serviceId);
  await expect(
    requestDeploy(h.test.db, {
      serviceId,
      workspaceId,
      trigger: "push",
      requestedBy: null,
      title: "Fix the cart",
      commit,
    }),
  ).rejects.toThrow(MOVING_REFUSAL);
}
