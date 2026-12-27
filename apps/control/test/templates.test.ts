import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { TEMPLATE_NEEDS_DOMAIN } from "@nearzero/shared";
import { sql } from "kysely";
import { NEEDS_ADDRESS, NEEDS_ADDRESS_NOTE } from "../src/compose-runtime/address.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { registerDomainHostnames } from "../src/domains/hostname-provider.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { defaultObjects } from "../src/services.ts";
import { TEMPLATES } from "../src/templates/catalog.ts";
import { type FakeCompose, installFakeCompose } from "./support/fake-compose.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { addMember, giveAccess, makeProject } from "./support/projects.ts";

/**
 * Templates through the API (spec 56) on a pretend server with a pretend Docker Compose and the
 * real hostnames: the list, the service one makes, its passwords in every environment, its
 * address, a refusal that leaves nothing behind, and who may use it.
 */

setDefaultTimeout(120_000);

const SERVER_IP = "198.51.100.40";
const records = new Map<string, string[]>();
const dns: DnsLookup = {
  async resolve4(name) {
    const found = records.get(name);
    if (found) return found;
    throw new LookupError("not_found", `${name} doesn't exist`);
  },
  async resolve6() {
    throw new LookupError("no_data", "none");
  },
  async resolveCname() {
    throw new LookupError("no_data", "none");
  },
  async resolveNs() {
    throw new LookupError("no_data", "none");
  },
  async soaSerialAt() {
    throw new LookupError("failed", "no answer");
  },
};

let h: Harness;
let compose: FakeCompose;
let worker: JobWorker;
let owner: Browser;
let serverId = "";
let runner: FakeRunner;

beforeAll(async () => {
  h = await createHarness({
    instanceEmail: INSTANCE_RESEND,
    extra: {
      objects: defaultObjects(),
      hostPublicIPv4: "203.0.113.10",
      domains: {
        platformDomain: "apps.example.com",
        managementHostname: "nearzero.example.com",
        dns,
        sleep: async () => {},
      },
    },
  });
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
  await sql`truncate job, deployment, router_route, hostname, dns_zone, project cascade`.execute(
    h.test.db,
  );
  records.clear();
  h.services.hostnameProviders = new HostnameProviders();
  registerDomainHostnames(h.services);
  owner = await setUpNamedOwner(h);
  const generated = await owner.post("/ssh-keys/generate", { type: "ed25519", name: "k" });
  const key = await owner.post("/ssh-keys", {
    name: "k",
    publicKey: generated.body.publicKey,
    privateKey: generated.body.privateKey,
  });
  const server = await owner.post("/servers", {
    name: "prod-1",
    sshKeyId: key.body.key.id,
    address: SERVER_IP,
    sshUser: "ubuntu",
  });
  serverId = server.body.server.id as string;
  runner = await FakeRunner.connect(h.test.db, h.services.runners, serverId);
  compose = installFakeCompose(runner);
});

/** Deploys at once: no service here waits to see whether it stays up. */
async function runJobs(): Promise<void> {
  const settled = JSON.stringify({ stabilitySeconds: 0 });
  await sql`update service set settings = settings
    || jsonb_build_object('deploy', coalesce(settings->'deploy', '{}'::jsonb) || ${settled}::jsonb)
  `.execute(h.test.db);
  while (await worker.runOnce()) {}
}

async function project(environments: string[] = []) {
  const made = await makeProject(owner, "Site", environments);
  return made.environments as Record<string, string>;
}

const create = (by: Browser, environmentId: string, body: Record<string, unknown> = {}) =>
  by.post(`/environments/${environmentId}/templates`, {
    templateId: "ghost",
    name: "Blog",
    serverId,
    ...body,
  });

async function variablesOf(serviceId: string): Promise<Record<string, string>> {
  const { body } = await owner.post(`/services/${serviceId}/variables/reveal`, {});
  const rows = body.rows as { name: string; value: string }[];
  return Object.fromEntries(rows.map((row) => [row.name, row.value]));
}

describe("the list", () => {
  test("says what each app is, and nothing of its file or its passwords", async () => {
    const { status, body } = await owner.get("/templates");
    expect(status).toBe(200);
    expect(body.templates).toHaveLength(TEMPLATES.length);
    const ghost = body.templates.find((item: { id: string }) => item.id === "ghost");
    expect(ghost).toEqual({
      id: "ghost",
      name: "Ghost",
      summary: "Blogs and paid newsletters.",
      category: "websites",
      website: "https://ghost.org",
      memory: null,
      needsAddress: true,
      firstVisit: "Open /ghost on its address to make your administrator account.",
    });
    expect(JSON.stringify(body)).not.toContain("DB_ROOT_PASSWORD");
    expect((await h.browser().get("/templates")).status).toBe(401);
  });
});

describe("creating from a template", () => {
  test("makes an ordinary Compose service, gives it a hostname and deploys it", async () => {
    const { development } = await project();
    const reply = await create(owner, development as string);
    expect(reply.status).toBe(201);
    expect(reply.body.service).toMatchObject({
      kind: "compose",
      name: "Blog",
      description: "Open /ghost on its address to make your administrator account.",
    });
    expect(reply.body.notes).toEqual([]);
    const id = reply.body.service.id as string;
    const secrets = await variablesOf(id);
    expect(Object.keys(secrets).sort()).toEqual(["DB_PASSWORD", "DB_ROOT_PASSWORD"]);
    expect(secrets.DB_PASSWORD).toMatch(/^[A-Za-z0-9]{20,}$/);
    await runJobs();
    const deployment = (await owner.get(`/deployments/${reply.body.deployment.id}`)).body
      .deployment;
    expect(deployment).toMatchObject({ status: "active", error: null });
    const host = (await owner.get(`/services/${id}/hostnames`)).body.hostnames[0].hostname;
    expect(host).toEndWith(".apps.example.com");
    const envFile = String(compose.deploys.at(-1)?.envFile);
    expect(envFile).toContain(`NEARZERO_URL="https://${host}"`);
    expect(envFile).toContain(`NEARZERO_HOST="${host}"`);

    // Nothing that people or logs read has a password in it.
    const log = (await owner.get(`/deployments/${reply.body.deployment.id}/log?lines=all`)).body;
    const audit = (await owner.get("/audit-log")).body;
    for (const text of [reply.body, log, audit].map((item) => JSON.stringify(item))) {
      for (const secret of Object.values(secrets)) expect(text).not.toContain(secret);
    }
    const event = await h.test.db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "service.created")
      .executeTakeFirstOrThrow();
    expect(event.details).toMatchObject({ kind: "compose", name: "Blog", template: "Ghost" });
  });

  test("the copies in other environments get passwords of their own", async () => {
    const { development, staging } = await project(["staging"]);
    const reply = await create(owner, development as string);
    expect(reply.body.alsoAddedTo).toHaveLength(1);
    const copy = (await owner.get(`/environments/${staging}/services`)).body.services[0];
    expect(copy.name).toBe("Blog");
    const here = await variablesOf(reply.body.service.id);
    const there = await variablesOf(copy.id);
    expect(Object.keys(there).sort()).toEqual(Object.keys(here).sort());
    for (const name of Object.keys(here)) {
      expect(there[name]).toMatch(/^[A-Za-z0-9]{20,}$/);
      expect(there[name]).not.toBe(here[name]);
    }
  });

  test("a person's own domain is checked first, added, and becomes the address", async () => {
    const { development } = await project();
    const wrong = await create(owner, development as string, { hostname: "blog.example.org" });
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.fields.hostname).toBeString();
    const none = await owner.get(`/environments/${development}/services`);
    expect(none.body.services).toEqual([]);

    records.set("blog.example.org", [SERVER_IP]);
    const reply = await create(owner, development as string, { hostname: "blog.example.org" });
    expect(reply.status).toBe(201);
    expect(reply.body.notes).toEqual([]);
    await runJobs();
    const envFile = String(compose.deploys.at(-1)?.envFile);
    expect(envFile).toContain('NEARZERO_URL="https://blog.example.org"');

    // Another domain can take over: deploying again is all it takes.
    records.set("news.example.org", [SERVER_IP]);
    const id = reply.body.service.id as string;
    const hostnames = (await owner.get(`/services/${id}/hostnames`)).body.hostnames;
    for (const item of hostnames) await owner.delete(`/domains/hostnames/${item.id}`);
    const added = await owner.post("/domains/hostnames", {
      hostname: "news.example.org",
      connect: { serviceId: id, path: "/" },
    });
    expect(added.status).toBe(201);
    await owner.post(`/services/${id}/deployments`, {});
    await runJobs();
    expect(String(compose.deploys.at(-1)?.envFile)).toContain(
      'NEARZERO_URL="https://news.example.org"',
    );
  });

  test("with no automatic hostname, an app that needs its address asks for a domain", async () => {
    const { development } = await project();
    const none = await owner.put(`/domains/defaults/${development}`, {
      source: "none",
      prefix: "",
    });
    expect(none.status).toBe(200);
    const refused = await create(owner, development as string);
    expect(refused.status).toBe(400);
    expect(refused.body.error.fields.hostname).toBe(TEMPLATE_NEEDS_DOMAIN);
    expect((await owner.get(`/environments/${development}/services`)).body.services).toEqual([]);
    // Adminer never needs to know where it is.
    const fine = await create(owner, development as string, { templateId: "adminer" });
    expect(fine.status).toBe(201);
    await runJobs();
    expect(compose.deploys).toHaveLength(1);
  });

  test("a template or a server that isn't there is refused by name", async () => {
    const { development } = await project();
    const unknown = await create(owner, development as string, { templateId: "nothing" });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.fields.templateId).toBeString();
    const host = await create(owner, development as string, { serverId: "host" });
    expect(host.status).toBe(400);
    expect(host.body.error.fields.serverId).toBeString();
    const nameless = await create(owner, development as string, { name: " " });
    expect(nameless.body.error.fields.name).toBe("Enter a name for the service.");
    const twice = await create(owner, development as string);
    expect(twice.status).toBe(201);
    expect((await create(owner, development as string)).status).toBe(409);
  });
});

describe("who may", () => {
  test("goes on Nearzero's own server where apps may run there (spec 58)", async () => {
    const hostRunner = await FakeRunner.connect(h.test.db, h.services.runners);
    compose = installFakeCompose(hostRunner);
    await owner.put("/host/deploys", { on: true });
    const { development } = await project();
    const reply = await create(owner, development as string, { serverId: "host" });
    expect(reply.status).toBe(201);
    expect(reply.body.service).toMatchObject({ serverId: "host", onHost: true });
    await runJobs();
    const { deployment } = (await owner.get(`/deployments/${reply.body.deployment.id}`)).body;
    expect(deployment).toMatchObject({ status: "active", error: null });
    expect(String(compose.deploys.at(-1)?.envFile)).toContain('NEARZERO_URL="https://');
  });

  test("creating needs the right to create services there; deploying its own", async () => {
    const { development, staging } = await project(["staging"]);
    const email = "maya@example.com";
    const maya = await addMember(h, owner, email, {
      capabilities: [],
      scope: { environmentIds: [development as string], serverIds: [serverId] },
    });
    expect((await maya.get("/templates")).status).toBe(200);
    expect((await create(maya, development as string)).status).toBe(403);
    expect((await create(maya, staging as string)).status).toBe(404);

    await giveAccess(h, owner, email, {
      capabilities: ["services.create"],
      scope: { environmentIds: [development as string], serverIds: [serverId] },
    });
    const made = await create(maya, development as string, { name: "Mine" });
    expect(made.status).toBe(201);
    if (made.body.deployment === null) {
      expect(made.body.notes.join(" ")).toContain("It isn't deployed yet:");
    }
    // A server out of their reach doesn't exist for them, and nothing is created.
    await giveAccess(h, owner, email, {
      capabilities: ["services.create"],
      scope: { environmentIds: [development as string] },
    });
    expect((await create(maya, development as string, { name: "Other" })).status).toBe(404);
  });
});

describe("the public address of any Compose file (spec 56.4)", () => {
  const FILE = `services:
  web:
    image: nginx:1.29
    expose: ["80"]
    environment:
      SITE_URL: \${NEARZERO_URL}
`;

  async function pasted(environmentId: string) {
    const made = await owner.post(`/environments/${environmentId}/services`, {
      kind: "compose",
      name: "Site",
      serverId,
      settings: { composeFile: FILE },
    });
    expect(made.status).toBe(201);
    return made.body.service.id as string;
  }

  async function deployed(serviceId: string) {
    const reply = await owner.post(`/services/${serviceId}/deployments`, {});
    expect(reply.status).toBe(202);
    await runJobs();
    return (await owner.get(`/deployments/${reply.body.deployment.id}`)).body.deployment;
  }

  test("is there without a variable of its own, and Preview says it is coming", async () => {
    const { development } = await project();
    const id = await pasted(development as string);
    const before = (await owner.get(`/services/${id}/compose/preview`)).body;
    expect(JSON.stringify(before)).toContain(JSON.stringify(NEEDS_ADDRESS_NOTE).slice(1, -1));
    expect(JSON.stringify(before)).not.toContain("which isn't set");
    expect((await deployed(id)).status).toBe("active");
    expect(String(compose.deploys.at(-1)?.envFile)).toMatch(/NEARZERO_URL="https:\/\/[^"]+"/);
    const after = (await owner.get(`/services/${id}/compose/preview`)).body;
    expect(JSON.stringify(after)).not.toContain("NEARZERO_URL or NEARZERO_HOST");
  });

  test("a service with no hostname is refused before anything changes", async () => {
    const { development } = await project();
    const id = await pasted(development as string);
    expect((await deployed(id)).status).toBe("active");
    const [automatic] = (await owner.get(`/services/${id}/hostnames`)).body.hostnames;
    await owner.delete(`/domains/hostnames/${automatic.id}`);
    const deploys = compose.deploys.length;
    const failed = await deployed(id);
    expect(failed).toMatchObject({ status: "failed", error: NEEDS_ADDRESS });
    expect(compose.deploys).toHaveLength(deploys);
  });
});
