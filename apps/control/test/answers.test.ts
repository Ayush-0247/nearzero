import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { NEARZERO_LABELS } from "@nearzero/shared";
import { sql } from "kysely";
import {
  answerLooks,
  answerWait,
  gapOf,
  saidSilent,
  watchAnswers,
} from "../src/deploys/answers.ts";
import { HostnameProviders } from "../src/deploys/hostnames.ts";
import { listenWait } from "../src/deploys/listen-check.ts";
import { registerDomainHostnames } from "../src/domains/hostname-provider.ts";
import { type DnsLookup, LookupError } from "../src/domains/settings.ts";
import { createJobCatalog } from "../src/jobs/catalog.ts";
import { JobQueue } from "../src/jobs/queue.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { silentLogger } from "../src/log.ts";
import { defaultObjects } from "../src/services.ts";
import { FakeRunner } from "./support/fake-runner.ts";
import {
  type Browser,
  createHarness,
  type Harness,
  INSTANCE_RESEND,
  setUpNamedOwner,
} from "./support/harness.ts";
import { makeProject, makeService } from "./support/projects.ts";

/**
 * Apps that run but answer nobody (spec 60.10): the service says so instead of Running, its page
 * says why, and it says Running again as soon as the app listens where its address sends visitors.
 */

setDefaultTimeout(60_000);

const nothing = async (): Promise<never> => {
  throw new LookupError("no_data", "none");
};
const dns: DnsLookup = {
  resolve4: nothing,
  resolve6: nothing,
  resolveCname: nothing,
  resolveNs: nothing,
  soaSerialAt: nothing,
};

/** Docker's own DNS server listens in every container on a user-defined network. */
const RESOLVER = { port: 38409, address: "127.0.0.11" };
const at = (port: number, address = "0.0.0.0") => ({ port, address });
const answer = (...sockets: { port: number; address: string }[]) => ({
  readable: true,
  via: "namespace",
  sockets: [RESOLVER, ...sockets],
});

let h: Harness;
let runner: FakeRunner;
let worker: JobWorker;
let owner: Browser;
const waits = { ...listenWait };
const looks = [...answerLooks.delaysMs];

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
  runner = await FakeRunner.connect(h.test.db, h.services.runners);
  worker = new JobWorker({
    db: h.test.db,
    queue: new JobQueue(h.test.db, { workerId: "test-worker" }),
    definitions: createJobCatalog(h.services),
    log: silentLogger,
  });
  Object.assign(listenWait, { timeoutMs: 400, pollMs: 50, settleMs: 100 });
});

afterAll(async () => {
  Object.assign(listenWait, waits);
  answerLooks.delaysMs = looks;
  h?.services.runners.stop();
  await h?.drop();
});

beforeEach(async () => {
  await h.reset();
  await sql`truncate job, deployment, router_route, hostname, dns_zone, service_hostname_state, environment_hostname_default, project cascade`.execute(
    h.test.db,
  );
  runner.containers.clear();
  runner.images.clear();
  runner.routes.clear();
  runner.commands.length = 0;
  runner.listeningAnswer = null;
  // The looks right after a deploy have their own test; the others look when they say so.
  answerLooks.delaysMs = [];
  h.services.hostnameProviders = new HostnameProviders();
  registerDomainHostnames(h.services);
  owner = await setUpNamedOwner(h);
  if (!h.services.runners.isOnline("host")) await runner.reconnect();
});

async function runJobs(): Promise<void> {
  while (await worker.runOnce()) {}
}

async function app(name = "web"): Promise<string> {
  const { environments } = await makeProject(owner, name === "web" ? "Shop" : name);
  const created = await makeService(owner, environments.development as string, {
    kind: "application",
    name,
    serverId: "host",
    settings: { image: "node:24-alpine" },
  });
  const id = created.service.id as string;
  await owner.patch(`/services/${id}/deploy-settings`, { stabilitySeconds: 0 });
  return id;
}

async function deploy(serviceId: string) {
  const reply = await owner.post(`/services/${serviceId}/deployments`, {});
  expect(reply.status).toBe(202);
  await runJobs();
  await runner.sendState();
  const id = reply.body.deployment.id as string;
  const log = (await owner.get(`/deployments/${id}/log?lines=all`)).body.text as string;
  return { ...(await owner.get(`/deployments/${id}`)).body.deployment, log };
}

const service = async (id: string) => (await owner.get(`/services/${id}`)).body.service;
const shown = async (id: string) =>
  (await owner.get(`/services/status?ids=${id}`)).body.services[0].live as string | null;

/** As if the app had been silent for `minutes` by now. */
async function silentFor(minutes: number): Promise<void> {
  await sql`update deployment set unanswered = unanswered || jsonb_build_object('since', ${new Date(
    Date.now() - minutes * 60_000,
  ).toISOString()}::text) where unanswered is not null`.execute(h.test.db);
}

/** Every app's turn: eight minutes of looks. */
async function everyTurn(): Promise<void> {
  for (let minute = 0; minute < 8; minute++) {
    await watchAnswers(h.services, Date.now() + minute * 60_000);
  }
}

const routed = () =>
  ([...runner.routes.values()] as { upstream: { port: number } }[]).map(
    (route) => route.upstream.port,
  );

describe("what an app's sockets say", () => {
  test("ports nobody answers, those that are, and those only open inside", () => {
    expect(gapOf([RESOLVER, at(3000)], [3000])).toBeNull();
    expect(gapOf([RESOLVER, at(3000, "::")], [3000, 3000])).toBeNull();
    expect(gapOf([RESOLVER], [3000])).toEqual({ ports: [3000], listening: [], inside: [] });
    expect(gapOf([at(5000)], [3000])).toEqual({ ports: [3000], listening: [5000], inside: [] });
    expect(gapOf([at(3000, "127.0.0.1")], [3000])).toEqual({
      ports: [3000],
      listening: [],
      inside: [3000],
    });
    expect(gapOf([at(4000)], [3000, 4000])).toEqual({
      ports: [3000],
      listening: [4000],
      inside: [],
    });
  });
});

describe("a first deploy whose app never listens", () => {
  test("goes live saying what it printed, and the service says Not answering until it answers", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer();
    const done = await deploy(id);
    expect(done.status).toBe("active");
    expect(done.log).toContain("answers Bad Gateway");
    expect(done.log).toContain("This app has no variables.");
    expect(done.log).toMatch(/What it printed so far:|It has printed nothing so far\./);
    expect(done.log).not.toContain("It's live at");
    expect(done.log).toMatch(
      /Deployment complete\. https:\/\/\S+ answers as soon as the app accepts connections on port 3000\./,
    );

    await silentFor(0);
    expect(await shown(id)).toBe("starting");
    expect((await service(id)).unanswered).toBeNull();
    await silentFor(2);
    expect(await shown(id)).toBe("silent");
    expect(await service(id)).toMatchObject({
      status: "running",
      live: "silent",
      unanswered: { ports: [3000], listening: [], inside: [] },
    });

    // Still nothing, then it listens after all (its database came up, say).
    await everyTurn();
    expect(await shown(id)).toBe("silent");
    runner.listeningAnswer = () => answer(at(3000));
    await watchAnswers(h.services);
    expect(await shown(id)).toBe("up");
    expect((await service(id)).unanswered).toBeNull();
    expect(routed()).toEqual([3000]);
  });

  test("is looked at again within seconds, without waiting for the minute", async () => {
    const id = await app();
    let asked = 0;
    // The deploy's own looks find nothing; the third one after it does.
    answerLooks.delaysMs = [0, 0, 0, 0, 0];
    let live = false;
    runner.listeningAnswer = () => {
      if (live) asked += 1;
      return live && asked >= 3 ? answer(at(3000)) : answer();
    };
    const reply = await owner.post(`/services/${id}/deployments`, {});
    expect(await worker.runOnce()).toBe(true);
    await runner.sendState();
    expect(reply.status).toBe(202);
    live = true;
    await runJobs();
    expect(asked).toBe(3);
    expect(await shown(id)).toBe("up");
  });

  test("traffic goes to the one other port it opens later, unless somebody typed the port", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer();
    const { id: deployment } = await deploy(id);
    runner.listeningAnswer = () => answer(at(8080));
    await watchAnswers(h.services);
    // Once may be a debugger that opens first.
    expect(routed()).toEqual([3000]);
    await watchAnswers(h.services);
    expect(routed()).toEqual([8080]);
    // Whoever looks why the port changed finds it in the deployment's log.
    expect((await owner.get(`/deployments/${deployment}/log?lines=all`)).body.text).toContain(
      "The app listens on port 8080, not 3000, so its visitors are sent to port 8080 now.",
    );
    expect(await shown(id)).toBe("up");
    expect((await service(id)).settings).toMatchObject({
      servicePort: 8080,
      servicePortSource: "listening",
    });
  });

  test("what changed while its ports were read stays changed", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer();
    await deploy(id);
    runner.listeningAnswer = () => answer(at(8080));
    await watchAnswers(h.services);
    // Somebody types a port, or takes the address away, while the server is asked.
    const during = (change: () => Promise<unknown>) => {
      runner.listeningAnswer = async () => {
        await change();
        return answer(at(8080));
      };
    };
    during(() =>
      sql`update service set settings = settings || '{"servicePortAuto": false}'`.execute(
        h.test.db,
      ),
    );
    await watchAnswers(h.services);
    expect(routed()).toEqual([3000]);
    await sql`update service set settings = settings || '{"servicePortAuto": true}'`.execute(
      h.test.db,
    );
    during(() => sql`delete from router_route`.execute(h.test.db));
    await watchAnswers(h.services);
    expect(await h.test.db.selectFrom("router_route").select("key").execute()).toEqual([]);
  });

  test("a port that was typed stays, and the page says where the app listens", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer();
    await deploy(id);
    await sql`update service set settings = settings || '{"servicePortAuto": false}'`.execute(
      h.test.db,
    );
    runner.listeningAnswer = () => answer(at(8080));
    await watchAnswers(h.services);
    await watchAnswers(h.services);
    expect(routed()).toEqual([3000]);
    await silentFor(2);
    expect((await service(id)).unanswered).toEqual({
      ports: [3000],
      listening: [8080],
      inside: [],
    });
  });

  test("a worker says Running once it has no address", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer();
    await deploy(id);
    await silentFor(5);
    expect(await shown(id)).toBe("silent");
    const { hostnames } = (await owner.get(`/services/${id}/hostnames`)).body;
    for (const hostname of hostnames as { id: string }[]) {
      expect((await owner.delete(`/domains/hostnames/${hostname.id}`)).status).toBe(200);
    }
    expect(await shown(id)).toBe("up");
  });

  test("the next deploy isn't held up, and says Running once it listens", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer();
    const first = await deploy(id);
    await silentFor(5);
    runner.listeningAnswer = (container) =>
      container.labels[NEARZERO_LABELS.deployment] === first.id ? answer() : answer(at(3000));
    const second = await deploy(id);
    expect(second.status).toBe("active");
    expect(second.log).not.toContain("It's live at");
    expect(await shown(id)).not.toBe("silent");
    await watchAnswers(h.services);
    expect(await shown(id)).toBe("up");
  });
});

describe("an app that answered before", () => {
  test("is said not to answer only after a second look", () => {
    const now = Date.now();
    const gap = { ports: [3000], listening: [], inside: [] };
    const since = (seconds: number) => new Date(now - seconds * 1000).toISOString();
    // The next look comes a minute after the first, and takes a moment.
    expect(saidSilent({ ...gap, since: since(75), fromDeploy: false }, now)).toBe(false);
    expect(saidSilent({ ...gap, since: since(95), fromDeploy: false }, now)).toBe(true);
    expect(saidSilent({ ...gap, since: since(61), fromDeploy: true }, now)).toBe(true);
  });

  test("one whose container can't be read in time doesn't keep the others waiting", async () => {
    const [slow, fine] = [await app(), await app("shop")];
    runner.listeningAnswer = () => answer(at(3000));
    await deploy(slow);
    await deploy(fine);
    runner.listeningAnswer = (container) =>
      container.labels[NEARZERO_LABELS.service] === slow
        ? new Promise((resolve) => setTimeout(() => resolve(answer()), 3000))
        : answer();
    const { appMs } = answerWait;
    answerWait.appMs = 200;
    try {
      await everyTurn();
    } finally {
      answerWait.appMs = appMs;
    }
    await silentFor(2);
    expect(await shown(fine)).toBe("silent");
    expect(await shown(slow)).toBe("up");
  });

  test("is found out when it stops listening while its container runs on, and its traffic stays", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer(at(3000), at(9090));
    const done = await deploy(id);
    expect(done.log).toContain("It's live at");
    await everyTurn();
    expect(await shown(id)).toBe("up");

    runner.listeningAnswer = () => answer(at(9090));
    await everyTurn();
    // Not said at the first sight of it: it may be starting its server again.
    expect(await shown(id)).toBe("up");
    await silentFor(2);
    await everyTurn();
    expect(await shown(id)).toBe("silent");
    // 9090 may be its metrics: visitors are never sent there.
    expect(routed()).toEqual([3000]);
    runner.listeningAnswer = () => answer(at(3000), at(9090));
    await watchAnswers(h.services);
    expect(await shown(id)).toBe("up");
  });

  test("a server that can't tell changes nothing", async () => {
    const id = await app();
    runner.listeningAnswer = () => answer();
    await deploy(id);
    await silentFor(2);
    runner.listeningAnswer = () => ({ readable: false, reason: "No." });
    await watchAnswers(h.services);
    expect(await shown(id)).toBe("silent");
    runner.disconnect();
    await watchAnswers(h.services);
    await runner.reconnect();
    await runner.sendState();
    expect(await shown(id)).toBe("silent");
  });
});
