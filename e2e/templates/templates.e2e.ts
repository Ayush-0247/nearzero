import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { $ } from "bun";
import { HostnameProviders } from "../../apps/control/src/deploys/hostnames.ts";
import { composeWebService } from "../../apps/control/src/domains/hostnames.ts";
import { createJobCatalog } from "../../apps/control/src/jobs/catalog.ts";
import { JobQueue } from "../../apps/control/src/jobs/queue.ts";
import { JobWorker } from "../../apps/control/src/jobs/worker.ts";
import { silentLogger } from "../../apps/control/src/log.ts";
import { createLinkCertificate } from "../../apps/control/src/runners/link-certificate.ts";
import { serveRunnerLink } from "../../apps/control/src/runners/link-paths.ts";
import { socketServer, upgraderFor } from "../../apps/control/src/runners/sockets.ts";
import { defaultObjects } from "../../apps/control/src/services.ts";
import { TEMPLATES } from "../../apps/control/src/templates/catalog.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpOwner,
} from "../../apps/control/test/support/harness.ts";
import { CONTROL_LISTEN, DindHost, eventually, PLATFORM } from "../runner/dind.ts";

/**
 * Every template on a real Docker (spec 56, acceptance 7), against a Docker-in-Docker host standing in for a
 * server:
 *
 *   bun run --cwd e2e test:templates        (NZ1_E2E_KEEP=1 keeps the host for a look afterwards)
 *   NZ1_E2E_TEMPLATES=ghost,n8n bun run --cwd e2e test:templates            (only these)
 *
 * Each template is created and deployed as a person does it, and has to answer through the
 * router with a page of its own. One is redeployed to see that its passwords and data stay. Each
 * is then deleted with its images, so the machine never holds more than one app at a time; the
 * databases several of them share stay. Every image is pulled from Docker Hub, several GB in
 * all, so this suite runs on GitHub's machines (.github/workflows/newest-docker.yml).
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `templates-${Date.now().toString(36)}`);
const HOST = new DindHost("nz1-templates");
const PORT = 4172;
const LINK_PORT = 4181;
const LINK = createLinkCertificate(["127.0.0.1"]);
const CONTROL_FROM_HOST = `https://host.docker.internal:${LINK_PORT}`;
const KEEP = process.env.NZ1_E2E_KEEP === "1";
const ROUTER_IMAGE = "traefik:v3.7.18";
/** The databases and caches more than one template runs: pulled once, kept to the end. */
const SHARED = ["postgres:", "mariadb:", "redis:", "traefik:"];

const only = (process.env.NZ1_E2E_TEMPLATES ?? "").split(",").filter(Boolean);
const CHOSEN = only.length ? TEMPLATES.filter(({ id }) => only.includes(id)) : TEMPLATES;

/** What each app has to answer: a path of its own, and a text only that app says there. */
const ANSWERS: Record<string, { path: string; text: string }> = {
  wordpress: { path: "/wp-admin/install.php", text: "WordPress" },
  ghost: { path: "/", text: "Ghost" },
  nextcloud: { path: "/status.php", text: '"installed":true' },
  docmost: { path: "/", text: "Docmost" },
  "paperless-ngx": { path: "/accounts/login/", text: "Paperless" },
  vaultwarden: { path: "/", text: "Vaultwarden" },
  "stirling-pdf": { path: "/", text: "Stirling" },
  drawio: { path: "/", text: "draw.io" },
  n8n: { path: "/", text: "n8n" },
  activepieces: { path: "/api/v1/flags", text: "CURRENT_VERSION" },
  listmonk: { path: "/admin/login", text: "listmonk" },
  umami: { path: "/login", text: "umami" },
  matomo: { path: "/", text: "Matomo" },
  metabase: { path: "/api/health", text: '"status":"ok"' },
  grafana: { path: "/login", text: "Grafana" },
  "uptime-kuma": { path: "/", text: "Uptime Kuma" },
  gitea: { path: "/", text: "Gitea" },
  nocodb: { path: "/api/v1/health", text: "OK" },
  adminer: { path: "/", text: "Adminer" },
  meilisearch: { path: "/health", text: '"status":"available"' },
};

let harness: Harness;
let owner: Browser;
let server: ReturnType<typeof Bun.serve>;
let linkServer: ReturnType<typeof Bun.serve>;
let worker: JobWorker;
let serverId = "";
let environmentId = "";

async function log(name: string, text: string): Promise<void> {
  await writeFile(join(WORK, `${name}.log`), text);
}

const hostOf = (id: string) => `${id}.test.localhost`;

async function curl(id: string): Promise<string> {
  const { path } = ANSWERS[id] as { path: string };
  const reply = await HOST.exec(
    `curl -fsL -m 20 --resolve '${hostOf(id)}:80:127.0.0.1' 'http://${hostOf(id)}${path}'`,
  );
  return reply.out;
}

async function answers(id: string): Promise<void> {
  const { path, text } = ANSWERS[id] as { path: string; text: string };
  let last = "";
  await eventually(
    `${id} to answer "${text}" at ${path}`,
    async () => {
      last = await curl(id);
      return last.toLowerCase().includes(text.toLowerCase());
    },
    240_000,
    3000,
  ).catch(async (error) => {
    await log(`answer-${id}`, last);
    throw new Error(`${String(error)}\nIt answered: ${last.slice(0, 600)}`);
  });
}

async function finished(id: string, deploymentId: string) {
  const done = await eventually(
    `${id} to finish deploying`,
    async () => {
      const view = (await owner.get(`/deployments/${deploymentId}`)).body.deployment;
      return ["queued", "building"].includes(view.status) ? null : view;
    },
    900_000,
    2000,
  );
  const text = (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text as string;
  await log(`deploy-${id}-${deploymentId.slice(0, 8)}`, text);
  if (done.status !== "active") throw new Error(`${id}: ${done.error}\n${text.slice(-3000)}`);
  return text;
}

/** Deletes the service with its volumes, then the images no other template uses. */
async function removeApp(id: string, serviceId: string, appName: string): Promise<void> {
  const started = await owner.post(`/services/${serviceId}/delete`, { confirm: id });
  if (started.status !== 202) throw new Error(JSON.stringify(started.body));
  const run = await eventually(
    `${id} to be deleted`,
    async () => {
      const reply = await owner.get(`/delete-runs/${started.body.run.id}`);
      return reply.body.run.state === "running" ? null : reply.body.run;
    },
    300_000,
    1000,
  );
  expect(run.state).toBe("succeeded");
  const project = `label=com.docker.compose.project=${appName}`;
  expect((await HOST.must(`docker ps -aq --filter ${project}`)).trim()).toBe("");
  expect((await HOST.must(`docker volume ls -q --filter ${project}`)).trim()).toBe("");
  const images = (await HOST.must("docker image ls --format '{{.Repository}}:{{.Tag}}'"))
    .trim()
    .split("\n")
    .filter((image) => image && !SHARED.some((name) => image.startsWith(name)));
  if (images.length) await HOST.exec(`docker image rm ${images.join(" ")}`);
}

beforeAll(async () => {
  await mkdir(WORK, { recursive: true });
  const target =
    PLATFORM === "linux/arm64" ? "bun-linux-arm64-musl" : "bun-linux-x64-musl-baseline";
  await $`bun build ${join(ROOT, "runner", "src", "main.ts")} --compile --target=${target} --outfile=${join(WORK, "nearzero-runner")}`.quiet();

  await HOST.start();
  await HOST.must("apk add --no-cache -q libstdc++ libgcc curl >/dev/null");
  await HOST.copyIn(join(WORK, "nearzero-runner"), "/usr/local/bin/nearzero-runner");
  await HOST.must(`docker pull -q ${ROUTER_IMAGE} >/dev/null`);

  harness = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects: defaultObjects(),
      runnerControlUrl: CONTROL_FROM_HOST,
      runnerControlFingerprint: LINK.fingerprint,
      // A server with automatic hostnames, so no template asks for a domain.
      domains: { platformDomain: "apps.example.com", managementHostname: "nearzero.example.com" },
    },
  });
  // The hostnames this suite can reach: <service name>.test.localhost, plain HTTP through the
  // router, to the inner service the domains area would pick.
  harness.services.hostnameProviders = new HostnameProviders();
  harness.services.hostnameProviders.register("e2e", async (request) => {
    const row = await harness.test.db
      .selectFrom("service")
      .select(["name", "settings"])
      .where("id", "=", request.serviceId)
      .executeTakeFirstOrThrow();
    const web = composeWebService(row.settings ?? {});
    if (!web) return { routes: [], notes: ["No web service found in the file."] };
    return {
      routes: [
        {
          host: hostOf(row.name),
          path: "/",
          port: web.port ?? request.port,
          composeService: web.name,
          https: false,
          automatic: true,
        },
      ],
      notes: [],
    };
  });
  const app = harness.app;
  server = Bun.serve({
    hostname: CONTROL_LISTEN,
    port: PORT,
    idleTimeout: 120,
    websocket: socketServer,
    fetch: (request, bun) =>
      app.fetch(request, {
        peerAddress: bun.requestIP(request)?.address,
        upgrade: upgraderFor(bun),
      }),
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
    log: silentLogger,
    pollIntervalMs: 250,
  });
  worker.start();
  owner = await setUpOwner(harness);
}, 1_800_000);

afterAll(async () => {
  await HOST.exec("cat /var/log/nearzero-runner.log").then((result) => log("runner", result.out));
  await worker?.stop({ graceMs: 1000 }).catch(() => {});
  harness?.services.runners.stop();
  server?.stop(true);
  linkServer?.stop(true);
  await harness?.drop();
  if (KEEP) {
    console.log(`Kept ${HOST.name}; remove it with: docker rm -fv ${HOST.name}`);
    return;
  }
  await HOST.remove();
}, 300_000);

describe("every template deploys and answers", () => {
  test("the server joins, and every template has an answer to wait for", async () => {
    expect(Object.keys(ANSWERS).sort()).toEqual(TEMPLATES.map(({ id }) => id).sort());
    expect(CHOSEN.length).toBeGreaterThan(0);
    const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "dind" });
    const key = await owner.post("/ssh-keys", {
      name: "dind",
      publicKey: generated.body.publicKey,
      privateKey: generated.body.privateKey,
    });
    const created = await owner.post("/servers", {
      name: "DinD server",
      sshKeyId: key.body.key.id,
      address: "127.0.0.1",
      port: 22,
      sshUser: "root",
    });
    expect(created.status).toBe(201);
    serverId = created.body.server.id;
    const join = await owner.post(`/servers/${serverId}/join-command`);
    await HOST.background(
      `/usr/local/bin/nearzero-runner join ${CONTROL_FROM_HOST} ${join.body.token} --fingerprint sha256:${LINK.fingerprint}`,
      "/var/log/nearzero-runner.log",
      {
        NEARZERO_RUNNER_STATE_DIR: "/var/lib/nearzero-runner",
        NEARZERO_ROUTER_DIR: "/etc/nearzero/router",
        NEARZERO_ROUTER_HOST_DIR: "/etc/nearzero/router",
        NEARZERO_ROUTER_IMAGE: ROUTER_IMAGE,
      },
    );
    await eventually(
      "the server to be ready",
      async () => (await owner.get(`/servers/${serverId}`)).body.server?.readiness === "ready",
      180_000,
      1000,
    );
    const project = await owner.post("/projects", { name: "Templates" });
    environmentId = project.body.environmentId;
  }, 300_000);

  for (const template of CHOSEN) {
    test(template.name, async () => {
      const { id } = template;
      const reply = await owner.post(`/environments/${environmentId}/templates`, {
        templateId: id,
        name: id,
        serverId,
      });
      if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
      const { service, deployment } = reply.body;
      try {
        const text = await finished(id, deployment.id);
        await answers(id);
        // The passwords Nearzero made are saved with the service and never in a log.
        const variables = await owner.post(`/services/${service.id}/variables/reveal`, {});
        for (const row of variables.body.rows as { name: string; value: string }[]) {
          expect(text.includes(row.value) ? `${row.name} is in the deploy log` : "").toBe("");
        }
        if (id === "nextcloud") {
          // Deployed again, it finds its database and files where it left them.
          const again = await owner.post(`/services/${service.id}/deployments`, {});
          await finished(id, again.body.deployment.id);
          await answers(id);
        }
      } catch (error) {
        const project = `label=com.docker.compose.project=${service.appName}`;
        const seen = await HOST.exec(
          `for c in $(docker ps -aq --filter ${project}); do docker inspect -f '{{.Name}} {{.State.Status}} {{.State.ExitCode}}' $c; docker logs --tail 80 $c 2>&1; done; df -h / | tail -1`,
        );
        await log(`containers-${id}`, seen.out);
        console.log(`${id} failed. Its containers:\n${seen.out.slice(-4000)}`);
        throw error;
      } finally {
        await removeApp(id, service.id, service.appName);
      }
    }, 1_500_000);
  }
});
