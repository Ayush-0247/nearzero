import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { sql } from "kysely";
import { ObjectRegistry } from "../src/access/objects.ts";
import { askedOptions, optionKeys } from "../src/compose-runtime/host-policy.ts";
import { planStack } from "../src/compose-runtime/plan.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { requestDeploy } from "../src/deploys/queue.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { registerProjectObjects } from "../src/projects/objects.ts";
import { registerServerObjects } from "../src/servers/servers.ts";
import { keepWhatRuns } from "../src/service-runtime/keep-what-runs.ts";
import { isDataFolder, isTimeFile } from "../src/service-runtime/server-options.ts";
import { TEMPLATES } from "../src/templates/catalog.ts";
import { templateVariables } from "../src/templates/create.ts";
import { type FakeCompose, installFakeCompose } from "./support/fake-compose.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, addServer, makeProject, makeService } from "./support/projects.ts";

/**
 * Risky Docker options on servers other than the Nearzero host (spec 65.3): an owner's or
 * administrator's deploy approves them, a member's, a push's and a webhook's is refused until
 * then, what asks again after an approval, and what already ran when the rule arrived.
 */

setDefaultTimeout(180_000);

let h: Harness;
let worker: JobWorker;
let owner: Browser;
let serverId: string;
let runner: FakeRunner;
let compose: FakeCompose;
let environmentId: string;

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
  await sql`truncate job, deployment, project cascade`.execute(h.test.db);
  h.services.hostnameProviders = new HostnameProviders();
  owner = await setUpNamedOwner(h);
  serverId = await addServer(h, owner, "Norwood");
  runner = await FakeRunner.connect(h.test.db, h.services.runners, serverId);
  compose = installFakeCompose(runner);
  environmentId = (await makeProject(owner, "Shop")).environments.development as string;
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function service(kind: "compose" | "application", settings: Record<string, unknown>) {
  const created = await makeService(owner, environmentId, {
    kind,
    name: kind === "compose" ? "stack" : "web",
    serverId,
    settings,
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return id;
}

const stack = (composeFile: string) => service("compose", { format: "compose", composeFile });

async function app(mounts: unknown[], image = "nginx:1.27") {
  const id = await service("application", { image, servicePort: 80 });
  const saved = await owner.put(`/services/${id}/mounts`, { mounts });
  if (saved.status !== 200) throw new Error(JSON.stringify(saved.body));
  return id;
}

const memberOf = (id: string) =>
  addMember(h, owner, "sam@example.com", {
    capabilities: ["services.create"],
    scope: { serviceIds: [id], serverIds: [serverId] },
  });

async function deploymentOf(id: string) {
  return (await owner.get(`/deployments/${id}`)).body.deployment as {
    status: string;
    error: string | null;
  };
}

/** A deploy somebody starts: refused at once (403), or run to its end. */
async function deploy(browser: Browser, id: string) {
  const reply = await browser.post(`/services/${id}/deployments`, {});
  if (reply.status !== 202) {
    return {
      http: reply.status as number,
      status: "refused",
      error: reply.body.error.message as string,
      log: "",
    };
  }
  await runJobs();
  const deploymentId = reply.body.deployment.id as string;
  const log = (await owner.get(`/deployments/${deploymentId}/log?lines=all`)).body.text as string;
  return { http: 202, ...(await deploymentOf(deploymentId)), log };
}

/** A deploy with no person, as a push makes it. */
async function push(id: string) {
  const row = await h.test.db
    .selectFrom("service")
    .select("workspace_id")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  const { deployment } = await requestDeploy(h.test.db, {
    serviceId: id,
    workspaceId: row.workspace_id,
    trigger: "webhook",
    requestedBy: null,
    cleanCache: false,
  });
  await runJobs();
  return deploymentOf(deployment.id);
}

const approvals = async () =>
  (
    await h.test.db
      .selectFrom("audit_event")
      .select(["details", "actor_person_id"])
      .where("action", "=", "service.options-approved")
      .orderBy("id")
      .execute()
  ).map((row) => (row.details as { options: string[] }).options);

const SOCKET = `services:
  panel:
    image: portainer/portainer-ce:2.21
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
`;

const ASK = "Ask an owner or administrator of this workspace to deploy it once.";

describe("Compose on another server (65.3)", () => {
  test("a member can't deploy the Docker socket until an owner did, and a change asks again", async () => {
    const id = await stack(SOCKET);
    const sam = await memberOf(id);
    const preview = (await sam.get(`/services/${id}/compose/preview`)).body;
    expect(preview.refused).toBe(true);
    expect(preview.refusal).toContain(ASK);
    const refused = await deploy(sam, id);
    expect(refused.http).toBe(403);
    expect(refused.error).toBe(
      `This Compose file uses options that reach past its own containers (docker socket). ${ASK} After that you can deploy it yourself.`,
    );
    // A push has no person: refused too, and nothing ran.
    const pushed = await push(id);
    expect(pushed.status).toBe("failed");
    expect(pushed.error).toContain(ASK);
    expect(compose.deploys).toEqual([]);

    expect((await owner.get(`/services/${id}/compose/preview`)).body.refused).toBe(false);
    const approved = await deploy(owner, id);
    expect(approved.status).toBe("active");
    expect(approved.log).toContain("Allowed for an owner or administrator: panel mounts");
    expect(await approvals()).toEqual([["Docker socket"]]);

    // The same again: the member, and a push.
    const again = await deploy(sam, id);
    expect(again.status).toBe("active");
    expect(again.log).toContain("(approved by an owner or administrator before): panel mounts");
    expect((await push(id)).status).toBe("active");

    // Another image with the same socket is another program with control of the server.
    await owner.patch(`/services/${id}`, {
      settings: { composeFile: SOCKET.replace("portainer/portainer-ce:2.21", "alpine") },
    });
    expect((await deploy(sam, id)).http).toBe(403);
    expect((await push(id)).status).toBe("failed");
    expect((await deploy(owner, id)).status).toBe("active");
    expect((await deploy(sam, id)).status).toBe("active");
    // An owner's deploy that approves nothing new isn't in the audit log again.
    await deploy(owner, id);
    expect(await approvals()).toEqual([["Docker socket"], ["Docker socket"]]);
  });

  test("an administrator approves like the owner, and a member's role doesn't", async () => {
    const id = await stack(SOCKET.replace("volumes:", "privileged: true\n    volumes:"));
    const priya = await addMember(h, owner, "priya@example.com", { role: "admin" });
    const sam = await memberOf(id);
    expect((await deploy(sam, id)).error).toContain("(privileged mode, docker socket)");
    expect((await deploy(priya, id)).status).toBe("active");
    expect((await deploy(sam, id)).status).toBe("active");
  });

  test("a data folder stays approved while its service changes; another folder asks", async () => {
    const file = (image: string, folder: string) =>
      `services:\n  files:\n    image: ${image}\n    volumes: ["${folder}:/data", "/etc/localtime:/etc/localtime:ro"]\n`;
    const id = await stack(file("nginx:1.27", "/srv/files"));
    const sam = await memberOf(id);
    expect((await deploy(sam, id)).error).toContain("(server paths outside the service's folder)");
    expect((await deploy(owner, id)).status).toBe("active");
    const change = (text: string) =>
      owner.patch(`/services/${id}`, { settings: { composeFile: text } });
    await change(file("nginx:1.28", "/srv/files"));
    expect((await push(id)).status).toBe("active");
    expect((await deploy(sam, id)).status).toBe("active");
    await change(file("nginx:1.28", "/srv/other"));
    expect((await push(id)).status).toBe("failed");
    expect((await deploy(sam, id)).http).toBe(403);
    // Read-only was approved: writing to the same folder wasn't, however the file says it.
    await change(file("nginx:1.28", "/srv/files").replace(":/data", ":/data:ro"));
    expect((await deploy(owner, id)).status).toBe("active");
    await change(file("nginx:1.28", "/srv/files"));
    expect((await deploy(sam, id)).http).toBe(403);
    await change(
      `services:\n  files:\n    image: nginx:1.28\n    volumes: ["/srv/files:/data:ro", "/srv/files:/data"]\n`,
    );
    expect((await deploy(sam, id)).http).toBe(403);
  });

  test("a network outside the stack and the clock settings ask nobody", async () => {
    const id = await stack(
      `services:
  web:
    image: nginx
    networks: [proxy]
    volumes: ["/etc/localtime:/etc/localtime:ro", "/etc/timezone:/etc/timezone:ro"]
networks:
  proxy: { external: true }
`,
    );
    const sam = await memberOf(id);
    expect((await sam.get(`/services/${id}/compose/preview`)).body.refused).toBe(false);
    const done = await deploy(sam, id);
    expect(done.status).toBe("active");
    expect(done.log).toContain("Note: The network proxy joins proxy");
    expect(await approvals()).toEqual([]);
  });

  test("a pasted file that pulls in another is for approvers, every time", async () => {
    const id = await stack("include: [./more.yml]\nservices:\n  web:\n    image: nginx\n");
    const sam = await memberOf(id);
    expect((await deploy(sam, id)).error).toContain("every time");
    expect((await deploy(owner, id)).status).toBe("active");
    expect((await deploy(sam, id)).http).toBe(403);
    expect((await push(id)).status).toBe("failed");
  });
});

describe("an app's folders on another server (65.3)", () => {
  const mount = (hostPath: string, readOnly = false) => ({
    type: "bind",
    hostPath,
    containerPath: "/mounted",
    readOnly,
  });

  test("the Docker socket asks, and asks again after any change", async () => {
    const id = await app([mount("/var/run/docker.sock")]);
    const sam = await memberOf(id);
    const refused = await deploy(sam, id);
    expect(refused.http).toBe(403);
    expect(refused.error).toBe(
      `This application mounts the Docker socket, and that reaches past its own container. ${ASK} After that you can deploy it yourself.`,
    );
    expect((await push(id)).status).toBe("failed");
    expect(runner.containers.size).toBe(0);
    expect((await deploy(owner, id)).status).toBe("active");
    expect(await approvals()).toEqual([["Docker socket"]]);
    expect((await push(id)).status).toBe("active");
    await owner.put(`/services/${id}/variables`, { text: "MODE=other\n" });
    expect((await push(id)).status).toBe("failed");
    expect((await deploy(sam, id)).http).toBe(403);
    // Reload runs the saved settings too.
    expect((await sam.post(`/services/${id}/reload`, {})).status).toBe(403);
  });

  test("a data folder stays approved while variables change", async () => {
    const id = await app([mount("/mnt/photos")]);
    const sam = await memberOf(id);
    expect((await deploy(sam, id)).http).toBe(403);
    expect((await deploy(owner, id)).status).toBe("active");
    await owner.put(`/services/${id}/variables`, { text: "MODE=other\n" });
    expect((await deploy(sam, id)).status).toBe("active");
    expect((await push(id)).status).toBe("active");
  });

  test("saving one tells a member who has to deploy it, and an owner nothing more", async () => {
    const id = await service("application", { image: "nginx", servicePort: 80 });
    const sam = await memberOf(id);
    const notes = async (browser: Browser, hostPath: string) => {
      const saved = await browser.put(`/services/${id}/mounts`, { mounts: [mount(hostPath)] });
      if (saved.status !== 200) throw new Error(JSON.stringify(saved.body));
      return saved.body.notes as string[];
    };
    expect(await notes(sam, "/srv/a")).toEqual([
      "Warning: The mount at /mounted is the server's folder /srv/a, outside the service's own volumes.",
      `${ASK} After that you can deploy it yourself.`,
    ]);
    expect(await notes(owner, "/srv/b")).toEqual([
      "Warning: The mount at /mounted is the server's folder /srv/b, outside the service's own volumes.",
      "Deploy to apply the change.",
    ]);
  });
});

describe("an install that had these before the rule (65.3)", () => {
  const before = () =>
    sql`update install_state set server_options_kept_at = null`.execute(h.test.db);

  test("what ran keeps running for members and pushes; what never ran asks", async () => {
    const running = await stack(SOCKET);
    const web = await app([
      { type: "bind", hostPath: "/etc", containerPath: "/host-etc", readOnly: true },
    ]);
    expect((await deploy(owner, running)).status).toBe("active");
    expect((await deploy(owner, web)).status).toBe("active");
    const never = (
      await makeService(owner, environmentId, {
        kind: "compose",
        name: "never",
        serverId,
        settings: { format: "compose", composeFile: SOCKET },
      })
    ).service.id as string;
    // As the version before left it: nothing approved.
    await h.test.db.updateTable("compose_stack").set({ approved_keys: [] }).execute();
    await h.test.db.deleteFrom("host_approval").execute();
    expect((await push(running)).status).toBe("failed");
    await before();

    expect(await keepWhatRuns(h.services)).toBe(2);
    expect((await push(running)).status).toBe("active");
    expect((await push(web)).status).toBe("active");
    const sam = await addMember(h, owner, "sam@example.com", {
      scope: { serviceIds: [running, web, never], serverIds: [serverId] },
    });
    expect((await deploy(sam, running)).status).toBe("active");
    expect((await deploy(sam, never)).http).toBe(403);
    // Only once: a later start approves nothing.
    await h.test.db.updateTable("compose_stack").set({ approved_keys: [] }).execute();
    expect(await keepWhatRuns(h.services)).toBe(0);
    expect((await push(running)).status).toBe("failed");
  });

  test("a new install has nothing to keep", async () => {
    const row = await h.test.db
      .selectFrom("install_state")
      .select("server_options_kept_at")
      .executeTakeFirstOrThrow();
    expect(row.server_options_kept_at).not.toBeNull();
    expect(await keepWhatRuns(h.services)).toBe(0);
  });
});

describe("what counts as data", () => {
  test("folders people keep things in, and not the server's own", () => {
    for (const path of [
      "/srv/files",
      "/mnt/disk1",
      "/data",
      "/opt/media",
      "/home/ubuntu/photos",
      "/var/lib/myapp",
      "/var/www/html",
      "/media/usb/films/",
    ]) {
      expect([path, isDataFolder(path)]).toEqual([path, true]);
    }
    for (const path of [
      "/",
      "/etc",
      "/etc/passwd",
      "/root/.ssh",
      "/usr/local/bin",
      "/lib64",
      "/proc",
      "/sys/fs/cgroup",
      "/nix",
      "/snap/core",
      "/ETC/passwd",
      "/dev/sda",
      "/run/containerd/containerd.sock",
      "/var",
      "/var/lib",
      "/var/lib/docker/volumes",
      "/var/lib/nearzero-runner/work",
      "/var/spool/cron",
      "/home",
      "/home/ubuntu",
      "/home/ubuntu/.ssh",
      "/srv/../etc",
      "/srv/podman.sock",
      "~/files",
      "data",
    ]) {
      expect([path, isDataFolder(path)]).toEqual([path, false]);
    }
    expect(isTimeFile("/etc/localtime", true)).toBe(true);
    expect(isTimeFile("/etc/localtime", false)).toBe(false);
    expect(isTimeFile("/etc/shadow", true)).toBe(false);
  });

  test("no template asks anybody", () => {
    for (const template of TEMPLATES) {
      const planned = planStack({
        file: template.file,
        source: { type: "raw", composeFile: template.file },
        appName: "stack-abc",
        serviceId: "s",
        deploymentId: null,
        variables: templateVariables(template),
        routes: [],
        onHost: false,
      });
      if (!planned.ok) throw new Error(`${template.id}: ${planned.problem}`);
      const asked = askedOptions(planned.plan.findings, { onHost: false, fromRepository: false });
      expect([template.id, asked]).toEqual([template.id, []]);
    }
  });

  test("everything that gives control of the server is asked about", () => {
    const asked = (lines: string, rest = "") => {
      const planned = planStack({
        file: `services:\n  a:\n    image: alpine\n${lines}${rest}`,
        source: { type: "raw", composeFile: "" },
        appName: "stack-abc",
        serviceId: "s",
        deploymentId: null,
        variables: [],
        routes: [],
        onHost: false,
      });
      if (!planned.ok) throw new Error(planned.problem);
      return optionKeys(
        askedOptions(planned.plan.findings, { onHost: false, fromRepository: false }),
      ).length;
    };
    for (const lines of [
      "    privileged: true\n",
      "    network_mode: host\n",
      "    pid: host\n",
      "    ipc: host\n",
      '    cap_add: ["SYS_ADMIN"]\n',
      '    devices: ["/dev/sda:/dev/sda"]\n',
      '    security_opt: ["apparmor=unconfined"]\n',
      '    volumes: ["/:/host"]\n',
      '    volumes: ["/run/containerd/containerd.sock:/c.sock"]\n',
      `    volumes: ["${"$"}{NOT_SET}:/x"]\n`,
      '    volumes_from: ["container:nearzero-runner"]\n',
      "    use_api_socket: true\n",
    ]) {
      expect([lines, asked(lines) > 0]).toEqual([lines, true]);
    }
    expect(
      asked(
        '    volumes: ["v:/x"]\n',
        "volumes:\n  v: { driver: local, driver_opts: { type: none, o: bind, device: /etc } }\n",
      ),
    ).toBe(1);
    expect(asked('    cap_add: ["NET_BIND_SERVICE"]\n    volumes: ["./data:/data"]\n')).toBe(0);
  });
});
