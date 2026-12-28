import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { VERSION } from "@nearzero/shared";
import { $ } from "bun";
import {
  HOST,
  inHost,
  loadInto,
  mustInHost,
  PLATFORM,
  plain,
  removeHost,
  startHost,
} from "../install/host.ts";
import { eventually } from "../runner/dind.ts";
import {
  downloadInstaller,
  lastPublicRelease,
  OFFICIAL_IMAGE,
  offerThisSource,
  reachRegistry,
  versionServed,
} from "./releases.ts";

/**
 * Upgrading what people have (spec 64): the last public release, installed with its own
 * installer from GitHub, moves to this source.
 *
 *   bun run --cwd e2e test:upgrade          (NZ1_E2E_KEEP=1 keeps the machines for a look;
 *                                            NZ1_E2E_UPGRADE_FROM=1.4.10 starts from that release)
 *
 * The public release runs on one machine and a server it set up over SSH on another. On that
 * server are an app with a volume and a domain, a Postgres with rows and a backup of it, and a
 * Compose service. The upgrade runs while the app and the database are asked all the time. Then
 * everything is there, the older release's backup restores, its version of the app comes back
 * with a rollback, and the documented way back to the older release works too.
 *
 * It downloads the public release's images, so it runs on GitHub's machines
 * (.github/workflows/newest-docker.yml, and release.yml before a release is published).
 */

const ROOT = resolve(import.meta.dir, "..", "..");
const WORK = join(ROOT, "e2e", ".work", `upgrade-${Date.now().toString(36)}`);
const IMAGE = process.env.NZ1_E2E_IMAGE ?? "nz1-nearzero:e2e-upgrade";
const NETWORK = "nz1-e2e-upgrade-net";
const SERVER = "nz1-e2e-upgrade-server";
const SERVER_IMAGE = "nz1-e2e-upgrade-alpine:test";
const KEEP = process.env.NZ1_E2E_KEEP === "1";
const OWNER = "owner@nz1-e2e.example.com";
const SHOP = "shop.example.com";
const JAR = "/root/nz1/cookies";
const SAVED = "/root/nz1/before-upgrade.sql";
const TOOLS_IMAGE = "rclone/rclone:1.71.2";
const MINIO_IMAGE = process.env.NZ1_E2E_MINIO_IMAGE ?? "bitnamilegacy/minio:2025.7.23";
const MINIO = { user: "nz-e2e-access", password: "nz-e2e-secret-0123456789", bucket: "nz-e2e" };
const V1 = "nginx:1.28-alpine";
const V2 = "nginx:1.29-alpine";
const PAGE = "written before the upgrade";

let from = "";
let hostIp = "";
let serverIp = "";
let password = "";
let serverId = "";
let environmentId = "";
let destinationId = "";
let backupKey = "";
let firstDeployment = "";
let before: { containers: string; rows: string; services: string; variables: string };
const ids: Record<string, string> = {};

async function log(name: string, text: string): Promise<void> {
  await writeFile(join(WORK, `${name}.log`), text);
}

async function onServer(command: string, stdin?: string): Promise<{ code: number; out: string }> {
  const child = Bun.spawn(["docker", "exec", "-i", SERVER, "sh", "-c", command], {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out: plain(out + err) };
}

async function mustOnServer(command: string, stdin?: string): Promise<string> {
  const result = await onServer(command, stdin);
  if (result.code !== 0)
    throw new Error(`"${command}" failed on ${SERVER} (${result.code}):\n${result.out}`);
  return result.out;
}

/** The console's API on the host, with the cookies of the last sign-in. */
async function api<T>(method: string, path: string, body?: unknown) {
  const result = await inHost(
    `curl -sS -c ${JAR} -b ${JAR} -X ${method} ${body === undefined ? "" : "-H 'content-type: application/json' --data @-"} -w '\\n%{http_code}' http://127.0.0.1:4321/api/v1${path}`,
    body === undefined ? {} : { stdin: JSON.stringify(body) },
  );
  const all = result.out.trimEnd().split("\n");
  const status = Number(all.pop());
  const text = all.join("\n");
  return { status, body: (text ? JSON.parse(text) : {}) as T };
}

async function must<T = Record<string, unknown>>(method: string, path: string, body?: unknown) {
  const reply = await api<T>(method, path, body);
  if (reply.status >= 400)
    throw new Error(`${method} ${path} → ${reply.status}: ${JSON.stringify(reply.body)}`);
  return reply.body;
}

async function finished(name: string, deploymentId: string): Promise<void> {
  const done = await eventually(
    `${name} to deploy`,
    async () => {
      const view = await must<{ deployment: { status: string; error: string | null } }>(
        "GET",
        `/deployments/${deploymentId}`,
      );
      return ["queued", "building"].includes(view.deployment.status) ? null : view.deployment;
    },
    15 * 60_000,
    2000,
  );
  const text = await api<{ text: string }>("GET", `/deployments/${deploymentId}/log?lines=all`);
  await log(`deploy-${name}-${deploymentId.slice(0, 8)}`, text.body.text ?? "");
  if (done.status !== "active")
    throw new Error(
      `${name} ${done.status}: ${done.error}\n${(text.body.text ?? "").slice(-2000)}`,
    );
}

async function deploy(name: string): Promise<string> {
  const started = await must<{ deployment: { id: string } }>(
    "POST",
    `/services/${ids[name]}/deployments`,
    {},
  );
  await finished(name, started.deployment.id);
  return started.deployment.id;
}

async function create(name: string, body: Record<string, unknown>): Promise<void> {
  const made = await must<{ service: { id: string } }>(
    "POST",
    `/environments/${environmentId}/services`,
    { name, serverId, ...body },
  );
  ids[name] = made.service.id;
}

/**
 * What a visitor's browser asks for: the shop's own address, followed to HTTPS once its DNS
 * points here. example.com gets no real certificate, so nobody checks it (-k).
 */
const VISIT = `-sSkL -m 10 --resolve ${SHOP}:80:127.0.0.1 --resolve ${SHOP}:443:127.0.0.1`;
const shop = (path = "") => onServer(`curl ${VISIT} http://${SHOP}/${path}`).then(({ out }) => out);

async function shopServes(text: string, path = ""): Promise<void> {
  let said = "";
  await eventually(
    `${SHOP}/${path} to answer "${text}"`,
    async () => {
      said = await shop(path);
      return said.includes(text);
    },
    90_000,
  ).catch((error) => {
    throw new Error(`${(error as Error).message}. It last said:\n${said.slice(0, 600)}`);
  });
}

/**
 * Where nginx names its version: at the foot of its own "not found" page. Its Server header says
 * nearzero on every address (spec 10.11).
 */
const NO_PAGE = "no-such-page";

const databaseContainer = `$(docker ps -q --filter label=dev.nearzero.service=SERVICE | head -n 1)`;
const sql = (statement: string) =>
  mustOnServer(
    `docker exec -i ${databaseContainer.replace("SERVICE", ids.db as string)} psql -U shop -d shop -tA -v ON_ERROR_STOP=1 -c "${statement}"`,
  ).then((out) => out.trim());
const rows = () => sql("select count(*) || '/' || sum(cents) from orders");

/** Every running container on the server but Nearzero's own: id and name. */
async function containers(): Promise<string> {
  const all = await mustOnServer("docker ps --no-trunc --format '{{.ID}} {{.Names}}'");
  return all
    .trim()
    .split("\n")
    .filter((line) => !/ nearzero-/.test(line))
    .sort()
    .join("\n");
}

async function serviceList(): Promise<string> {
  const all = await Promise.all(
    Object.entries(ids).map(async ([name, id]) => {
      const { service } = await must<{ service: { name: string; kind: string } }>(
        "GET",
        `/services/${id}`,
      );
      return `${name}: ${service.name} ${service.kind}`;
    }),
  );
  return all.sort().join("\n");
}

/** Their real values, as Show values gives them. */
const variables = async () =>
  JSON.stringify(await must("POST", `/services/${ids.web}/variables/reveal`, {}));

async function runFinished(id: string, name: string) {
  const done = await eventually(
    `${name} to finish`,
    async () => {
      const { run } = await must<{
        run: { open: boolean; status: string; error: string | null; file: { key: string } | null };
      }>("GET", `/backup-runs/${id}`);
      return run.open ? null : run;
    },
    600_000,
    1500,
  );
  const text = await api<{ text: string }>("GET", `/backup-runs/${id}/log`);
  await log(`run-${name}`, text.body.text ?? "");
  if (done.status !== "succeeded") throw new Error(`${name} ${done.status}: ${done.error}`);
  return done;
}

const signIn = (secret: string) => api("POST", "/auth/sign-in", { email: OWNER, password: secret });

/** Runs an installer the way the install command does: piped to bash, without a terminal. */
async function runInstaller(name: string, script: string, env: Record<string, string> = {}) {
  const result = await inHost(`cat ${script} | bash`, {
    env: { NEARZERO_PUBLIC_IP: hostIp, ...env },
  });
  await log(name, result.out);
  if (result.code !== 0) throw new Error(`${name} failed (${result.code}):\n${result.out}`);
  return result.out;
}

interface ServerView {
  readiness: string;
  runner: { connected?: boolean; version: string | null };
}
const server = async () =>
  (await must<{ server: ServerView }>("GET", `/servers/${serverId}`)).server;

/** Asks something on the server again and again until `stop`, and answers what each try said. */
async function askAlways(name: string, command: string, everySeconds: number) {
  await mustOnServer(`rm -f /tmp/${name}.stop /tmp/${name}.log`);
  await $`docker exec -d ${SERVER} sh -c ${`while [ ! -e /tmp/${name}.stop ]; do ${command} >> /tmp/${name}.log 2>&1; sleep ${everySeconds}; done; touch /tmp/${name}.done`}`.quiet();
  return async () => {
    await mustOnServer(`touch /tmp/${name}.stop`);
    await eventually(
      `${name} to stop`,
      async () => (await onServer(`test -e /tmp/${name}.done`)).code === 0,
    );
    const text = await mustOnServer(`cat /tmp/${name}.log`);
    await log(`always-${name}`, text);
    return text.trim().split("\n");
  };
}

let broken = "";

/** A step of the story: what follows a failed one could only fail for the same reason. */
function step(name: string, run: () => Promise<void>, timeoutMs: number): void {
  test(
    name,
    async () => {
      if (broken) throw new Error(`Not run: "${broken}" failed before it.`);
      try {
        await run();
      } catch (error) {
        broken = name;
        const control = await inHost("docker logs --tail 60 nearzero-control 2>&1");
        const runner = await onServer("tail -n 40 /var/log/nearzero-runner.log 2>&1");
        console.log(`Nearzero's last lines:\n${control.out}\nThe runner's:\n${runner.out}`);
        throw error;
      }
    },
    timeoutMs,
  );
}

beforeAll(async () => {
  await mkdir(WORK, { recursive: true });
  from = await lastPublicRelease();
  console.log(`Upgrading from the public release ${from} to this source, ${VERSION}.`);
  if (process.env.NZ1_E2E_PREBUILT !== "1") {
    await $`docker build --platform ${PLATFORM} -t ${IMAGE} ${ROOT}`.quiet();
  }
  await $`docker rm --force --volumes ${SERVER}`.quiet().nothrow();
  await $`docker network rm ${NETWORK}`.quiet().nothrow();
  // Addresses kept for examples (RFC 5737): like a rented server's, they count as public ones, so
  // Nearzero points domains at the server.
  await $`docker network create --label nz1-e2e=true --subnet 203.0.113.0/24 ${NETWORK}`.quiet();
  const addressOf = async (name: string) =>
    (
      await $`docker inspect --format ${`{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`} ${name}`.text()
    ).trim();

  await startHost();
  await $`docker network connect ${NETWORK} ${HOST}`.quiet();
  hostIp = await addressOf(HOST);
  await mustInHost("apk add --no-cache -q bash curl util-linux-misc openssl jq >/dev/null");
  await mustInHost("mkdir -p /root/nz1");
  await $`docker cp ${join(ROOT, "installer", "install.sh")} ${HOST}:/root/nz1/install.sh`.quiet();

  // The server: Alpine with SSH as root and Docker already installed (setup keeps it).
  await $`docker build -q -t ${SERVER_IMAGE} ${join(ROOT, "e2e", "server-setup", "images", "alpine")}`.quiet();
  await $`docker run -d --privileged --cgroupns=private --name ${SERVER} --label nz1-e2e=true --network ${NETWORK} -v /var/lib/docker -v /var/lib/containerd ${SERVER_IMAGE}`.quiet();
  serverIp = await addressOf(SERVER);
  await mustOnServer("apk add --no-cache -q docker docker-cli-buildx curl jq bash >/dev/null");
  await mustOnServer("(dockerd >/var/log/dockerd.log 2>&1 &) ; true");
  await eventually(
    "the server's Docker",
    async () => (await onServer("docker info >/dev/null 2>&1")).code === 0,
    90_000,
  );
  // The DNS people ask: shop.example.com and the rest of example.com point at the server.
  await mustOnServer(
    `apk add --no-cache -q dnsmasq >/dev/null && dnsmasq --no-resolv --no-hosts --bind-interfaces --listen-address=${serverIp} --address=/example.com/${serverIp} --local=/example.com/`,
  );
  // What a public release pulls from Docker Hub on the server, from this machine's copy.
  for (const image of [V1, V2]) await loadInto(SERVER, image);
}, 3_600_000);

afterAll(async () => {
  await log("control", (await inHost("docker logs nearzero-control 2>&1 | tail -n 3000")).out);
  await log("server-runner", (await onServer("cat /var/log/nearzero-runner.log 2>&1")).out);
  if (KEEP) {
    console.log(`Kept ${HOST} and ${SERVER}; remove them with: docker rm -fv ${HOST} ${SERVER}`);
    return;
  }
  await removeHost();
  await $`docker rm --force --volumes ${SERVER}`.quiet().nothrow();
  await $`docker network rm ${NETWORK}`.quiet().nothrow();
  await $`docker image rm ${SERVER_IMAGE}`.quiet().nothrow();
  if (process.env.NZ1_E2E_PREBUILT !== "1") await $`docker image rm ${IMAGE}`.quiet().nothrow();
}, 300_000);

describe("the last public release, as people have it", () => {
  step(
    "installs with its own installer from GitHub",
    async () => {
      const script = await downloadInstaller(from);
      const said = await runInstaller("1-install-public", script, { NEARZERO_ADMIN_EMAIL: OWNER });
      password = /Password\s+([A-Za-z0-9]{24}) \(shown once/.exec(said)?.[1] ?? "";
      expect(password).not.toBe("");
      expect(await versionServed()).toBe(from);
      // A name points at the server before Nearzero gives it to an app: the test's own DNS says so.
      await mustInHost(
        `echo 'NEARZERO_DNS_RESOLVERS=${serverIp}' >> /opt/nearzero/.env && cd /opt/nearzero && docker compose up -d control`,
      );
      await eventually("Nearzero to answer again", async () => (await versionServed()) === from);
      expect((await signIn(password)).status).toBe(200);
      await must("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Norwood" });
      await must("POST", "/onboarding/finish", {});
    },
    1_800_000,
  );

  step(
    "sets up a server over SSH",
    async () => {
      const made = await must<{ publicKey: string; privateKey: string }>(
        "POST",
        "/ssh-keys/generate",
        { type: "ed25519", name: "deploy" },
      );
      const key = await must<{ key: { id: string } }>("POST", "/ssh-keys", {
        name: "deploy",
        publicKey: made.publicKey,
        privateKey: made.privateKey,
      });
      await mustOnServer(
        "cat >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys",
        `${made.publicKey.trim()}\n`,
      );
      const added = await must<{ server: { id: string } }>("POST", "/servers", {
        name: "Summerfield",
        sshKeyId: key.key.id,
        address: serverIp,
        sshUser: "root",
      });
      serverId = added.server.id;
      await must("POST", `/servers/${serverId}/setup`, {});
      const run = await eventually(
        "setup to finish",
        async () => {
          const view = await must<{
            setup: { run: { state: string; failure: { message: string } | null } | null };
          }>("GET", `/servers/${serverId}/setup`);
          return view.setup.run && view.setup.run.state !== "running" ? view.setup.run : null;
        },
        30 * 60_000,
        3000,
      );
      const text = await api<{ text: string }>("GET", `/servers/${serverId}/setup/log`);
      await log("2-setup", text.body.text ?? "");
      expect(run.failure).toBeNull();
      await eventually(
        "the server to be ready",
        async () => (await server()).readiness === "ready",
        120_000,
      );
      expect((await server()).runner.version).toBe(from);
    },
    2_400_000,
  );

  step(
    "runs an app with a volume and a domain, a Postgres with rows, and a Compose service",
    async () => {
      const project = await must<{ environmentId: string }>("POST", "/projects", { name: "Shop" });
      environmentId = project.environmentId;

      await create("web", { kind: "application", settings: { image: V1, servicePort: 80 } });
      await must("PUT", `/services/${ids.web}/mounts`, {
        mounts: [
          { type: "volume", id: "pages", name: "pages", containerPath: "/usr/share/nginx/html" },
        ],
      });
      await must("PUT", `/services/${ids.web}/variables`, {
        text: "GREETING=hello\nSECRET_KEY=nz-e2e-kept-over-the-upgrade\n",
      });
      firstDeployment = await deploy("web");
      await must("POST", "/domains/hostnames", {
        hostname: SHOP,
        connect: { serviceId: ids.web, port: 80 },
      });
      const web = `$(docker ps -q --filter label=dev.nearzero.service=${ids.web} | head -n 1)`;
      await mustOnServer(
        `echo '${PAGE}' | docker exec -i ${web} tee /usr/share/nginx/html/index.html >/dev/null`,
      );
      await shopServes(PAGE);
      // A second version, so the first is one to go back to after the upgrade.
      await must("PATCH", `/services/${ids.web}`, { settings: { image: V2 } });
      await deploy("web");
      await shopServes("nginx/1.29", NO_PAGE);
      await shopServes(PAGE);

      await create("db", { kind: "postgres", settings: { user: "shop", databaseName: "shop" } });
      await deploy("db");
      await sql("create table orders (id serial primary key, cents int not null)");
      await sql("insert into orders (cents) select n from generate_series(1, 5000) n");
      expect(await rows()).toBe("5000/12502500");

      await create("cache", {
        kind: "compose",
        settings: {
          composeFile: `services:\n  page:\n    image: ${V1}\n    volumes:\n      - kept:/kept\nvolumes:\n  kept:\n`,
        },
      });
      await deploy("cache");
    },
    2_400_000,
  );

  step(
    "backs the database up to a bucket",
    async () => {
      await mustOnServer(
        `docker pull -q ${MINIO_IMAGE} >/dev/null && docker pull -q ${TOOLS_IMAGE} >/dev/null`,
      );
      await mustOnServer(
        `docker run -d --name nz-minio --restart always -p 9000:9000 -e MINIO_ROOT_USER=${MINIO.user} -e MINIO_ROOT_PASSWORD=${MINIO.password} ${MINIO_IMAGE}`,
      );
      const gateway = (
        await mustOnServer(
          "docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'",
        )
      ).trim();
      const endpoint = `http://${gateway}:9000`;
      await eventually(
        "MinIO to answer",
        async () => (await onServer(`curl -sf ${endpoint}/minio/health/live`)).code === 0,
        90_000,
      );
      await mustOnServer(
        `docker run --rm -e RCLONE_CONFIG_M_TYPE=s3 -e RCLONE_CONFIG_M_PROVIDER=Minio -e RCLONE_CONFIG_M_ACCESS_KEY_ID=${MINIO.user} -e RCLONE_CONFIG_M_SECRET_ACCESS_KEY=${MINIO.password} -e RCLONE_CONFIG_M_ENDPOINT=${endpoint} ${TOOLS_IMAGE} mkdir m:${MINIO.bucket}`,
      );
      const added = await must<{ destination: { id: string } }>("POST", "/backup-destinations", {
        name: "MinIO",
        provider: "minio",
        endpoint,
        bucket: MINIO.bucket,
        region: "us-east-1",
        accessKeyId: MINIO.user,
        secretAccessKey: MINIO.password,
      });
      destinationId = added.destination.id;
      await eventually(
        "the bucket",
        async () =>
          (
            await must<{ ok: boolean }>("POST", `/backup-destinations/${destinationId}/test`, {
              serverId,
            })
          ).ok,
        60_000,
        2000,
      );
      const { schedule } = await must<{ schedule: { id: string } }>(
        "POST",
        `/services/${ids.db}/backup-schedules`,
        { destinationId, folder: "daily", cron: "0 3 * * *", keep: null },
      );
      const { run } = await must<{ run: { id: string } }>(
        "POST",
        `/backup-schedules/${schedule.id}/run`,
        {},
      );
      backupKey = (await runFinished(run.id, "backup-before")).file?.key ?? "";
      expect(backupKey).not.toBe("");
    },
    900_000,
  );
});

describe("upgrading it to this source", () => {
  step(
    "the app and the database answer every time while the install command runs again",
    async () => {
      // Step 1 of the docs' Update your server: save Nearzero's own database.
      await mustInHost(`nearzero backup-db ${SAVED}`);
      before = {
        containers: await containers(),
        rows: await rows(),
        services: await serviceList(),
        variables: await variables(),
      };
      await offerThisSource(IMAGE);

      const app = await askAlways(
        "app",
        `curl ${VISIT} -o /dev/null -w '%{http_code}\\n' http://${SHOP}/`,
        0.1,
      );
      const database = await askAlways(
        "database",
        `docker exec ${databaseContainer.replace("SERVICE", ids.db as string)} psql -U shop -d shop -tAc 'select count(*) from orders'`,
        0.5,
      );
      const said = await runInstaller("3-upgrade", "/root/nz1/install.sh");
      expect(said).toContain(
        "Found Nearzero in /opt/nearzero: this run upgrades it and keeps its settings.",
      );
      expect(await versionServed()).toBe(VERSION);
      // The server's own runner is updated over SSH by itself; the app keeps answering then too.
      await eventually(
        "the server's runner to be updated",
        async () => {
          const view = await server();
          return view.readiness === "ready" && view.runner.version === VERSION;
        },
        15 * 60_000,
        3000,
      );
      await Bun.sleep(5_000);
      const answers = await app();
      const counts = await database();
      console.log(
        `While it upgraded: ${answers.length} requests to the app and ${counts.length} questions to the database.`,
      );
      expect(answers.length).toBeGreaterThan(100);
      expect(answers.filter((code) => code !== "200")).toEqual([]);
      expect(counts.length).toBeGreaterThan(20);
      expect(counts.filter((count) => count !== "5000")).toEqual([]);
      expect(await containers()).toBe(before.containers);
    },
    2_400_000,
  );

  step(
    "everything is still there: the session, the password, services, variables and rows",
    async () => {
      // The cookies are the ones from before the upgrade.
      expect((await api("GET", "/me")).status).toBe(200);
      expect(await serviceList()).toBe(before.services);
      expect(await variables()).toBe(before.variables);
      expect(await rows()).toBe(before.rows);
      expect(await shop()).toContain(PAGE);
      const { deployments } = await must<{ deployments: { id: string; status: string }[] }>(
        "GET",
        `/services/${ids.web}/deployments`,
      );
      expect(deployments.length).toBe(2);
      expect((await signIn(password)).status).toBe(200);
    },
    300_000,
  );

  step(
    "the backup made by the older release restores",
    async () => {
      await sql("delete from orders where id > 10");
      expect(await rows()).toBe("10/55");
      const { run } = await must<{ run: { id: string } }>("POST", `/services/${ids.db}/restores`, {
        destinationId,
        key: backupKey,
        confirm: "db",
      });
      await runFinished(run.id, "restore-after");
      expect(await rows()).toBe(before.rows);
    },
    900_000,
  );

  step(
    "the version deployed by the older release comes back, and new deploys work",
    async () => {
      const { deployment } = await must<{ deployment: { id: string } }>(
        "POST",
        `/deployments/${firstDeployment}/rollback`,
        {},
      );
      await finished("web-rollback", deployment.id);
      await shopServes("nginx/1.28", NO_PAGE);
      await deploy("web");
      await shopServes(PAGE);
      await deploy("db");
      expect(await rows()).toBe(before.rows);
      await deploy("cache");
    },
    1_800_000,
  );
});

describe("going back to the release before", () => {
  step(
    "the documented steps bring it back with its data, and the app keeps running",
    async () => {
      const running = await containers();
      await reachRegistry();
      // The docs' "Go back to an earlier version", line by line.
      await mustInHost(
        `sed -i 's#^NEARZERO_IMAGE=.*#NEARZERO_IMAGE=${OFFICIAL_IMAGE}:${from}#' /opt/nearzero/.env`,
      );
      await log("5-restore-db", await mustInHost(`nearzero restore-db ${SAVED} --yes`));
      await runInstaller("6-older-installer", `/root/nz1/v${from}/install.sh`);
      expect(await versionServed()).toBe(from);
      expect((await signIn(password)).status).toBe(200);
      expect(await serviceList()).toBe(before.services);
      await eventually(
        "the server to be ready again",
        async () => (await server()).readiness === "ready",
        300_000,
        3000,
      );
      expect(await containers()).toBe(running);
      expect(await shop()).toContain(PAGE);
      expect(await rows()).toBe(before.rows);
      await deploy("web");
      await shopServes(PAGE);
    },
    1_800_000,
  );

  step(
    "and it upgrades again",
    async () => {
      await mustInHost("echo '127.0.0.1 ghcr.io # nz1-e2e' >> /etc/hosts");
      await runInstaller("7-upgrade-again", "/root/nz1/install.sh");
      expect(await versionServed()).toBe(VERSION);
      expect(await serviceList()).toBe(before.services);
      await eventually(
        "the server to be ready",
        async () => (await server()).readiness === "ready",
        300_000,
        3000,
      );
      await deploy("web");
      await shopServes(PAGE);
      expect(await rows()).toBe(before.rows);
    },
    1_800_000,
  );
});
