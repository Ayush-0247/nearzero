import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MOVE_LABEL, type ProjectMoveView } from "@nearzero/shared";
import { $ } from "bun";
import { ObjectRegistry } from "../../apps/control/src/access/objects.ts";
import { createJobCatalog } from "../../apps/control/src/jobs/catalog.ts";
import { JobQueue } from "../../apps/control/src/jobs/queue.ts";
import { JobWorker } from "../../apps/control/src/jobs/worker.ts";
import { createLogger } from "../../apps/control/src/log.ts";
import { registerProjectObjects } from "../../apps/control/src/projects/objects.ts";
import { createLinkCertificate } from "../../apps/control/src/runners/link-certificate.ts";
import { serveRunnerLink } from "../../apps/control/src/runners/link-paths.ts";
import { registerServerObjects } from "../../apps/control/src/servers/servers.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  setUpOwner,
} from "../../apps/control/test/support/harness.ts";
import { workspaceIdOf } from "../../apps/control/test/support/projects.ts";
import { CONTROL_LISTEN, DindHost, eventually, PLATFORM } from "../runner/dind.ts";

/**
 * Moving a project to another workspace (spec 55) between two Docker-in-Docker hosts standing in
 * for a server of each workspace:
 *
 *   until mkdir /tmp/nearzero-next-dind.lock 2>/dev/null; do sleep 10; done
 *   bun run --cwd e2e test:moves; rmdir /tmp/nearzero-next-dind.lock
 *
 * The control plane runs in this process with its job worker; a compiled runner in each host
 * joined it. A project with Postgres, an app with a volume and a Compose stack with a ./ folder
 * and a volume is deployed on the first. A cancelled move leaves it running there and nothing on
 * the second; a finished one has every row and file on the second, with owners, modes and links,
 * and serves from there. Then the second server goes along to a third workspace: its containers
 * never stop, and a deploy works there. NZ1_E2E_KEEP=1 keeps the hosts.
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `moves-${Date.now().toString(36)}`);
const OLD = new DindHost("nz1-moves-old");
const NEW = new DindHost("nz1-moves-new");
const LINK_PORT = 4199;
const LINK = createLinkCertificate(["127.0.0.1"]);
const CONTROL_FROM_HOST = `https://host.docker.internal:${LINK_PORT}`;
const KEEP = process.env.NZ1_E2E_KEEP === "1";
const ROUTER_IMAGE = "traefik:v3.7.18";
const SITE_IMAGE = "nginx:1.29-alpine";
const STACK = `services:
  site:
    image: ${SITE_IMAGE}
    volumes:
      - ./pages:/usr/share/nginx/html
      - kept:/var/kept
volumes:
  kept:
`;

let harness: Harness;
let owner: Browser;
let linkServer: ReturnType<typeof Bun.serve>;
let worker: JobWorker;
const servers = { old: "", new: "" };
const workspaces = { acme: "", studio: "", client: "" };
const project = { id: "", environmentId: "" };
const ids = { db: "", web: "", stack: "" };
let login = { user: "", database: "" };

/** What Nearzero logged, for the story of a move that didn't go as it should. */
const logged: string[] = [];
const log = createLogger({
  level: "info",
  write: (line) => {
    if (!line.includes('"msg":"request"')) logged.push(line);
  },
});

const act = (workspaceId: string) => owner.post(`/workspaces/${workspaceId}/switch`);

async function containerOf(host: DindHost, serviceId: string): Promise<string> {
  return eventually("the service's container", async () => {
    const { out } = await host.exec(
      `docker ps -q --filter label=dev.nearzero.service=${serviceId} --filter status=running`,
    );
    return out.trim().split("\n")[0];
  });
}

async function inside(host: DindHost, serviceId: string, command: string): Promise<string> {
  const container = await containerOf(host, serviceId);
  return (await host.must(`docker exec ${container} sh -c '${command}'`)).trim();
}

async function deployAndWait(serviceId: string, name: string): Promise<void> {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  if (reply.status !== 202) throw new Error(JSON.stringify(reply.body));
  const id = reply.body.deployment.id as string;
  const done = await eventually(
    `${name} to deploy`,
    async () => {
      const view = (await owner.get(`/deployments/${id}`)).body.deployment;
      return ["queued", "building"].includes(view.status) ? null : view;
    },
    900_000,
    1000,
  );
  if (done.status !== "active") {
    throw new Error((await owner.get(`/deployments/${id}/log?lines=all`)).body.text);
  }
}

async function addServer(host: DindHost, name: string, address: string): Promise<string> {
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name });
  const key = await owner.post("/ssh-keys", {
    name,
    publicKey: generated.body.publicKey,
    privateKey: generated.body.privateKey,
  });
  const created = await owner.post("/servers", {
    name,
    sshKeyId: key.body.key.id,
    address,
    port: 22,
    sshUser: "root",
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  const id = created.body.server.id as string;
  const join = await owner.post(`/servers/${id}/join-command`);
  await host.background(
    `/usr/local/bin/nearzero-runner join ${CONTROL_FROM_HOST} ${join.body.token} --fingerprint sha256:${LINK.fingerprint}`,
    "/var/log/nearzero-runner.log",
    {
      NEARZERO_RUNNER_STATE_DIR: "/var/lib/nearzero-runner",
      // As setup writes it on a server; this one is a container with its own Docker beside it.
      NEARZERO_RUNNER_CONTAINERIZED: "false",
      NEARZERO_ROUTER_DIR: "/etc/nearzero/router",
      NEARZERO_ROUTER_HOST_DIR: "/etc/nearzero/router",
      NEARZERO_ROUTER_IMAGE: ROUTER_IMAGE,
    },
  );
  await eventually(
    `${name} to be ready`,
    async () => (await owner.get(`/servers/${id}`)).body.server?.readiness === "ready",
    180_000,
    1000,
  );
  return id;
}

async function createService(kind: string, name: string, settings: object): Promise<string> {
  const reply = await owner.post(`/environments/${project.environmentId}/services`, {
    kind,
    name,
    serverId: servers.old,
    settings,
  });
  if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
  return reply.body.service.id as string;
}

async function startMove(
  workspaceId: string,
  leaves: string,
  choice: { way: "bring" | "copy"; serverId?: string },
): Promise<string> {
  const choices = { workspaceId, servers: { [leaves]: choice } };
  const planned = await owner.post(`/projects/${project.id}/move-plan`, choices);
  if (!planned.body.plan?.canMove) throw new Error(JSON.stringify(planned.body));
  const reply = await owner.post(`/projects/${project.id}/move`, {
    ...choices,
    fingerprint: planned.body.plan.fingerprint,
    confirm: "Shop",
  });
  if (reply.status !== 202) throw new Error(JSON.stringify(reply.body));
  return reply.body.move.id as string;
}

async function lookAt(moveId: string): Promise<ProjectMoveView> {
  return (await owner.get(`/project-moves/${moveId}`)).body.move;
}

/** Where a move stands on every side, in its own words and both runners'. */
async function storyOf(moveId: string): Promise<string> {
  const { state, phase, waitingFor, message, error, items } = await lookAt(moveId);
  const parts = [
    JSON.stringify({ state, phase, waitingFor, message, error, items }, null, 2),
    `Nearzero's log:\n${logged.slice(-40).join("\n")}`,
  ];
  for (const host of [OLD, NEW]) {
    const { out } = await host.exec(
      "tail -n 40 /var/log/nearzero-runner.log; docker ps -a --format '{{.Names}} {{.Status}}'; ls -la /var/lib/nearzero-runner/work/moves",
      {},
      20_000,
    );
    parts.push(`${host.name}:\n${out}`);
  }
  return parts.join("\n\n");
}

/** Waits for something about a move; when it doesn't come, the failure tells the story. */
async function during<T>(moveId: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const story = await storyOf(moveId).catch((reason) => `Its story couldn't be read: ${reason}`);
    throw new Error(`${(error as Error).message}\n\n${story}`);
  }
}

const ended = (moveId: string) =>
  during(
    moveId,
    eventually(
      "the move to end",
      async () => {
        const move = await lookAt(moveId);
        return move.state === "running" ? null : move;
      },
      600_000,
      500,
    ),
  );

/** What the app's volume holds: owner, mode, kind and size of each entry, links, and sums. */
const LISTING =
  'cd /srv/files && find . | sort | xargs stat -c "%n %u:%g %a %F %s" && readlink link && md5sum big | cut -c1-32';

beforeAll(async () => {
  await mkdir(WORK, { recursive: true });
  const target =
    PLATFORM === "linux/arm64" ? "bun-linux-arm64-musl" : "bun-linux-x64-musl-baseline";
  await $`bun build ${join(ROOT, "runner", "src", "main.ts")} --compile --target=${target} --outfile=${join(WORK, "nearzero-runner")}`.quiet();
  await Promise.all(
    [OLD, NEW].map(async (host) => {
      await host.start();
      await host.must("apk add --no-cache -q libstdc++ libgcc >/dev/null");
      await host.copyIn(join(WORK, "nearzero-runner"), "/usr/local/bin/nearzero-runner");
      await host.must(
        `docker pull -q ${ROUTER_IMAGE} >/dev/null && docker pull -q ${SITE_IMAGE} >/dev/null`,
      );
    }),
  );
  const objects = new ObjectRegistry();
  registerProjectObjects(objects);
  registerServerObjects(objects);
  harness = await createHarness({
    log,
    extra: {
      objects,
      runnerControlUrl: CONTROL_FROM_HOST,
      runnerControlFingerprint: LINK.fingerprint,
    },
  });
  linkServer = serveRunnerLink(harness.app, {
    hostname: CONTROL_LISTEN,
    port: LINK_PORT,
    certificate: LINK.certificate,
    key: LINK.key,
    idleTimeoutSeconds: 120,
  });
  worker = new JobWorker({
    db: harness.test.db,
    queue: new JobQueue(harness.test.db, { workerId: "e2e-worker" }),
    definitions: createJobCatalog(harness.services),
    log,
    pollIntervalMs: 250,
  });
  worker.start();
  owner = await setUpOwner(harness);
}, 1_800_000);

afterAll(async () => {
  for (const [name, host] of [
    ["old", OLD],
    ["new", NEW],
  ] as const) {
    const { out } = await host.exec("cat /var/log/nearzero-runner.log");
    await writeFile(join(WORK, `runner-${name}.log`), out);
  }
  await worker?.stop({ graceMs: 1000 }).catch(() => {});
  harness?.services.runners.stop();
  linkServer?.stop(true);
  await harness?.drop();
  if (KEEP) {
    console.log(`Kept ${OLD.name} and ${NEW.name}; remove them with docker rm -fv.`);
    return;
  }
  await Promise.all([OLD.remove(), NEW.remove()]);
}, 300_000);

describe("moving a project to another workspace", () => {
  test("a project runs on a server of the first workspace, and the second has its own", async () => {
    workspaces.acme = await workspaceIdOf(owner);
    servers.old = await addServer(OLD, "old-1", "127.0.0.1");
    const made = await owner.post("/projects", { name: "Shop" });
    project.id = made.body.project.id;
    project.environmentId = made.body.environmentId;

    ids.db = await createService("postgres", "db", {});
    await deployAndWait(ids.db, "db");
    const { connection } = (await owner.post(`/services/${ids.db}/connection/reveal`, {})).body;
    login = { user: connection.user, database: connection.database };
    await inside(
      OLD,
      ids.db,
      `psql -v ON_ERROR_STOP=1 -U ${login.user} -d ${login.database} -c "create table orders as select n as id, md5(n::text) as code from generate_series(1, 50000) n"`,
    );

    ids.web = await createService("application", "web", { servicePort: 80 });
    await owner.put(`/services/${ids.web}/source`, { type: "image", image: SITE_IMAGE });
    await owner.patch(`/services/${ids.web}/deploy-settings`, { stabilitySeconds: 1 });
    await owner.put(`/services/${ids.web}/mounts`, {
      mounts: [{ type: "volume", name: "files", containerPath: "/srv/files" }],
    });
    await deployAndWait(ids.web, "web");
    await inside(
      OLD,
      ids.web,
      [
        "cd /srv/files",
        "mkdir -p deep/er empty",
        "head -c 300000000 /dev/urandom > big",
        "echo hello > deep/er/note",
        "chown -R 1001:1002 deep && chmod 750 deep && chmod 600 deep/er/note",
        "chown 1001:1002 . && chmod 1777 empty",
        "ln -s deep/er/note link",
      ].join(" && "),
    );

    ids.stack = await createService("compose", "site", { composeFile: STACK });
    await deployAndWait(ids.stack, "site");
    await inside(OLD, ids.stack, "echo stack page > /usr/share/nginx/html/index.html");
    await inside(OLD, ids.stack, "echo kept > /var/kept/note");

    workspaces.studio = (await owner.post("/workspaces", { name: "Studio" })).body.workspace.id;
    await act(workspaces.studio);
    servers.new = await addServer(NEW, "new-1", "127.0.0.2");
    await act(workspaces.acme);
  }, 1_200_000);

  test("cancelled while it copies: everything runs where it was, and nothing is left behind", async () => {
    const moveId = await startMove(workspaces.studio, servers.old, {
      way: "copy",
      serverId: servers.new,
    });
    await during(
      moveId,
      eventually(
        "the app's volume to be on its way",
        async () => {
          const move = await lookAt(moveId);
          if (move.state !== "running") throw new Error(`It ended: ${move.message} ${move.error}`);
          return move.items.some((item) => item.serviceId === ids.web && item.copiedBytes > 0);
        },
        180_000,
        100,
      ),
    );
    expect((await owner.post(`/project-moves/${moveId}/cancel`, {})).status).toBe(200);
    const move = await ended(moveId);
    expect(move.state).toBe("cancelled");
    expect(move.switched).toBe(false);
    for (const id of Object.values(ids)) await containerOf(OLD, id);
    expect((await NEW.must(`docker volume ls -q --filter label=${MOVE_LABEL}`)).trim()).toBe("");
    expect((await NEW.must("docker ps -aq --filter name=nearzero-move")).trim()).toBe("");
    expect((await OLD.must("docker ps -aq --filter name=nearzero-move")).trim()).toBe("");
    expect(
      (await NEW.must("ls -A /var/lib/nearzero-runner/work/moves 2>/dev/null; true")).trim(),
    ).toBe("");
  }, 600_000);

  test("copied: every row and file is on the other workspace's server, and it runs there", async () => {
    const before = await inside(OLD, ids.web, LISTING);
    const plan = (
      await owner.post(`/projects/${project.id}/move-plan`, {
        workspaceId: workspaces.studio,
        servers: { [servers.old]: { way: "copy", serverId: servers.new } },
      })
    ).body.plan;
    // The volumes' real sizes, read on the server.
    expect(plan.copyBytes).toBeGreaterThan(300_000_000);
    const move = await ended(
      await startMove(workspaces.studio, servers.old, { way: "copy", serverId: servers.new }),
    );
    expect(move).toMatchObject({ state: "done", switched: true, error: null });
    expect(move.items.map((item) => item.state)).toEqual(["done", "done", "done"]);

    expect(
      await inside(
        NEW,
        ids.db,
        `psql -U ${login.user} -d ${login.database} -tAc "select count(*), md5(string_agg(code, chr(44) order by id)) from orders"`,
      ),
    ).toMatch(/^50000\|[0-9a-f]{32}$/);
    expect(await inside(NEW, ids.web, LISTING)).toBe(before);
    expect(before).toContain("./deep/er/note 1001:1002 600 regular file 6");
    expect(await inside(NEW, ids.stack, "wget -qO- http://127.0.0.1/")).toBe("stack page");
    expect(await inside(NEW, ids.stack, "cat /var/kept/note")).toBe("kept");

    // The old server keeps the old data, and nothing of it runs or is routed there.
    for (const id of Object.values(ids)) {
      const { out } = await OLD.exec(`docker ps -aq --filter label=dev.nearzero.service=${id}`);
      expect(out.trim()).toBe("");
    }
    expect(move.notes.join(" ")).toContain("The old data is still on old-1");
    const kept = (await OLD.must("docker volume ls -q")).trim().split("\n");
    expect(kept.filter((name) => /files|kept|data/.test(name)).length).toBeGreaterThanOrEqual(3);
    expect((await owner.get(`/projects/${project.id}`)).status).toBe(404);
    await act(workspaces.studio);
    expect((await owner.get(`/projects/${project.id}`)).status).toBe(200);
  }, 1_200_000);

  test("its server goes along to a third workspace: nothing stops, and a deploy works there", async () => {
    const running = "docker ps --no-trunc --format '{{.ID}} {{.Names}}' | sort";
    const started = `docker inspect -f '{{.State.StartedAt}}' $(docker ps -q | sort)`;
    const before = [await NEW.must(running), await NEW.must(started)];
    workspaces.client = (await owner.post("/workspaces", { name: "Client" })).body.workspace.id;
    await act(workspaces.studio);
    const move = await ended(await startMove(workspaces.client, servers.new, { way: "bring" }));
    expect(move).toMatchObject({ state: "done", switched: true, error: null });
    expect([await NEW.must(running), await NEW.must(started)]).toEqual(before);

    await act(workspaces.client);
    expect((await owner.get(`/servers/${servers.new}`)).status).toBe(200);
    await deployAndWait(ids.web, "web in its third workspace");
    expect(await inside(NEW, ids.web, "cat /srv/files/deep/er/note")).toBe("hello");
  }, 600_000);
});
