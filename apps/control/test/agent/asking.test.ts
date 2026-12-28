import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import type { FormRequest } from "@nearzero/shared";
import { deployRepositoryCapability } from "../../src/agent/catalog/asking.ts";
import {
  intentOf,
  projectNameFromWords,
  repositoryAddress,
  repositoryLink,
} from "../../src/agent/flows/parse.ts";
import type { PublicRefs } from "../../src/agent/flows/public-repo.ts";
import { configureAgent } from "../../src/agent/settings.ts";
import { answerFromWords } from "../../src/agent/words.ts";
import { FakeGitHosts, type FakeRepository } from "../support/fake-git-hosts.ts";
import type { Browser } from "../support/harness.ts";
import { setUpNamedOwner } from "../support/harness.ts";
import { addServer, makeProject, makeService } from "../support/projects.ts";
import {
  type AgentHarness,
  call,
  createAgentHarness,
  savedEvents,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./support.ts";

/**
 * Spec 62: the Agent asks with buttons at every point of a chat, a typed message can be the
 * answer, and a deploy from Git looks the same the second time as the first.
 */

setDefaultTimeout(60_000);

type Picker = Extract<FormRequest, { kind: "picker" }>;

const picker = (
  purpose: Picker["purpose"],
  options: Picker["options"],
  extra: Partial<Picker> = {},
): Picker => ({ kind: "picker", purpose, title: "?", options, searchable: false, ...extra });

describe("a typed message as the answer (62.1)", () => {
  const accounts = picker("provider", [
    { value: "a1", label: "Team one (GitHub)", description: "Connected as acme-labs" },
    { value: "a2", label: "Team two (GitHub)", description: "Connected as mia" },
  ]);
  const projects = picker(
    "project",
    [
      { value: "p1", label: "shop" },
      { value: "p2", label: "blog" },
    ],
    {
      input: {
        kind: "project_name",
        label: "Name of the new project",
        placeholder: "Project name",
        button: "Create project",
        open: "New project",
        suggestion: "web",
      },
    },
  );
  const branches = picker("branch", [
    { value: "main", label: "main", description: "Default branch" },
    { value: "develop", label: "develop" },
  ]);
  const repositories = picker("repository", [
    { value: "acme/web", label: "acme/web" },
    { value: "acme/api", label: "acme/api" },
  ]);
  const choice = picker("choice", [
    { value: "Restart it", label: "Restart it" },
    { value: "Leave it", label: "Leave it" },
  ]);

  test("an option by its name, its account, a typo or its words around it", () => {
    expect(answerFromWords(accounts, "acme-labs")?.option).toBe("a1");
    expect(answerFromWords(accounts, "acme-lasb")?.option).toBe("a1");
    expect(answerFromWords(accounts, "Team two")?.option).toBe("a2");
    expect(answerFromWords(projects, "put it in the shop project please")?.option).toBe("p1");
    expect(answerFromWords(branches, "use the default branch")?.option).toBe("main");
    expect(answerFromWords(branches, "develop")?.option).toBe("develop");
    expect(answerFromWords(repositories, "the api one")?.option).toBe("acme/api");
    expect(answerFromWords(choice, "restart it")?.option).toBe("Restart it");
    expect(answerFromWords(choice, "the second one")?.option).toBe("Leave it");
    expect(answerFromWords(choice, "2")?.option).toBe("Leave it");
  });

  test("the Agent's own question takes any words", () => {
    expect(answerFromWords(choice, "only after midnight")).toEqual({
      outcome: "typed",
      text: "only after midnight",
    });
  });

  test("a new project by its name; a no or a question is never a name", () => {
    expect(answerFromWords(projects, "Storefront project")).toEqual({
      outcome: "typed",
      text: "Storefront",
    });
    expect(answerFromWords(projects, "a new project called shop")).toEqual({
      outcome: "typed",
      text: "shop",
    });
    expect(answerFromWords(projects, "new project")).toEqual({ outcome: "typed", text: "web" });
    // A chat that waits since 1.4.14 has the new project among its options.
    const before = picker("project", [
      { value: "new", label: 'New project "web"' },
      { value: "p1", label: "shop" },
    ]);
    expect(answerFromWords(before, "a new one")?.option).toBe("new");
    for (const words of ["never mind", "no", "which one is best?", "show me the logs", "cancel"]) {
      expect(answerFromWords(projects, words)).toBeNull();
    }
    expect(projectNameFromWords("call it Night Owl")).toBe("Night Owl");
    expect(projectNameFromWords("project")).toBeNull();
    // Talk is never the name of a project that then gets the deploy (63.5).
    for (const words of [
      "forget it",
      "leave it",
      "hold on",
      "actually no",
      "whatever",
      "idk",
      "i don't know",
      "not that one",
      "wrong repo",
      "somewhere else",
      "maybe later",
      "sorry, wait",
      "whatever you want",
      "the other one",
    ]) {
      expect([words, answerFromWords(projects, words)]).toEqual([words, null]);
      expect([words, projectNameFromWords(words)]).toEqual([words, null]);
    }
    for (const name of ["Second Brain", "Good Food", "shop-2", "Internal Tools"]) {
      expect(projectNameFromWords(name)).toBe(name);
    }
    expect(projectNameFromWords("call it Whatever")).toBe("Whatever");
  });

  test("the first, the second or the last of what shows as buttons, whatever is asked (63.5)", () => {
    expect(answerFromWords(projects, "the second one")?.option).toBe("p2");
    expect(answerFromWords(projects, "the first project")?.option).toBe("p1");
    expect(answerFromWords(branches, "the last one")?.option).toBe("develop");
    const servers = picker("server", [
      { value: "check", label: "Check again" },
      { value: "open", label: "Open Servers", href: "/x" },
      { value: "s1", label: "Use prod-1" },
    ]);
    expect(answerFromWords(servers, "prod-1")?.option).toBe("s1");
    expect(answerFromWords(servers, "use prod-1 please")?.option).toBe("s1");
    expect(answerFromWords(servers, "prod-2")).toBeNull();
    expect(answerFromWords(servers, "the third one")?.option).toBe("s1");
    expect(answerFromWords(servers, "the second one")).toBeNull();
    // A list with search has no order anyone sees.
    const many = Array.from({ length: 9 }, (_, n) => ({ value: `b${n}`, label: `branch-x${n}` }));
    expect(answerFromWords(picker("branch", many), "the second one")).toBeNull();
  });

  test("a repository's link, a name that isn't listed, and no wish for an account", () => {
    const link = "https://github.com/acme/site";
    expect(answerFromWords(accounts, link)).toEqual({ outcome: "typed", text: link });
    expect(answerFromWords(accounts, "no need to connect a git provider")?.outcome).toBe("typed");
    expect(answerFromWords(repositories, "acme/other")).toEqual({
      outcome: "typed",
      text: "acme/other",
    });
    expect(answerFromWords(repositories, "git@github.com:acme/web.git")).toBeNull();
  });

  test("a confirmation is never read out of a message, a button that leaves isn't pressed", () => {
    const confirm = picker("confirm", [
      { value: "yes", label: "Roll back" },
      { value: "no", label: "Keep it" },
    ]);
    expect(answerFromWords(confirm, "Roll back")).toBeNull();
    const connect = picker("provider", [
      { value: "connect:github", label: "Connect GitHub", href: "/x" },
    ]);
    expect(answerFromWords(connect, "Connect GitHub")).toBeNull();
    expect(answerFromWords({ kind: "project_delete" } as FormRequest, "delete it")).toBeNull();
  });

  test("the variables form can be skipped in words, not filled in", () => {
    const form = { kind: "variables" } as FormRequest;
    expect(answerFromWords(form, "deploy without them")).toEqual({ outcome: "skipped" });
    expect(answerFromWords(form, "skip")).toEqual({ outcome: "skipped" });
    expect(answerFromWords(form, "DATABASE_URL=postgres://x")).toBeNull();
    expect(answerFromWords(form, "why are they needed?")).toBeNull();
    // What may mean the deploy itself never starts it.
    for (const words of ["no", "not now", "later", "stop", "cancel"]) {
      expect(answerFromWords(form, words)).toBeNull();
    }
  });
});

describe("what a message asks for (62.1, 62.2)", () => {
  test("another deployment starts the Git steps with nothing known", () => {
    for (const words of [
      "lets do another deployment",
      "do one more deployment",
      "another deployment please",
      "deploy another app",
      "deploy another repo",
    ]) {
      expect(intentOf(words)).toMatchObject({ flow: "git_import", repository: null, deploy: true });
    }
    // It may mean the service just talked about: the model decides.
    expect(intentOf("do another deployment of web")).toBeNull();
    expect(intentOf("start a new deployment")).toBeNull();
  });

  test("connecting a Git account, also with some connected already", () => {
    expect(intentOf("connect a git provider")).toMatchObject({ connect: true, provider: null });
    expect(intentOf("connect git provider")).toMatchObject({ connect: true, provider: null });
    expect(intentOf("add another GitHub account")).toMatchObject({
      connect: true,
      provider: "github",
    });
    expect(intentOf("connect my github")).toMatchObject({ provider: "github" });
    expect((intentOf("connect my github") as { connect?: boolean }).connect).toBeFalsy();
  });
});

describe("a repository's address (63.6)", () => {
  test("what a host adds to a link is left out; GitLab's groups in groups are read", () => {
    const full = (text: string) => repositoryLink(text)?.fullName ?? null;
    expect(full("https://github.com/acme/web?tab=readme-ov-file#install")).toBe("acme/web");
    expect(full("https://github.com/acme/web#readme")).toBe("acme/web");
    expect(full("deploy github.com/acme/web.")).toBe("acme/web");
    expect(full("https://gitlab.com/acme/platform/apps/web")).toBe("acme/platform/apps/web");
    expect(repositoryLink("https://gitlab.com/acme/platform/web/-/tree/feature/x")).toMatchObject({
      fullName: "acme/platform/web",
      branch: "feature/x",
    });
    // A page of a repository isn't a request to deploy it.
    expect(full("https://github.com/acme/web/issues/3")).toBeNull();
    expect(full("https://gitlab.com/acme/web/-/issues/3")).toBeNull();
  });

  test("anything else is named for what it is, never guessed", () => {
    expect(repositoryAddress("acme/web")).toBeNull();
    expect(repositoryAddress("https://mia:s3cret@github.com/acme/web")).toEqual({
      kind: "credentials",
    });
    expect(repositoryAddress("git@github.com:acme/web.git")).toEqual({ kind: "ssh" });
    expect(repositoryAddress("https://git.example.com/acme/web.git")).toEqual({
      kind: "path",
      host: "git.example.com",
      fullName: "acme/web",
    });
  });

  test("two repositories in one sentence are the model's: neither is dropped", () => {
    expect(intentOf("deploy acme/web and acme/api")).toBeNull();
    expect(intentOf("import acme/web, acme/api")).toBeNull();
    expect(
      intentOf("deploy https://github.com/acme/web and https://github.com/acme/api"),
    ).toBeNull();
    expect(intentOf("deploy the acme/web repo from the apps/api folder")).toMatchObject({
      repository: "acme/web",
      folder: "apps/api",
    });
  });

  test("the folder the model passes for the root is no folder", () => {
    const folder = (said: string) => {
      const asked = deployRepositoryCapability.guided?.({ repository: "acme/web", folder: said });
      return (asked as { folder?: string | null } | undefined)?.folder;
    };
    for (const root of [".", "./", "/", ""]) expect([root, folder(root)]).toEqual([root, null]);
    expect(folder("./apps/api/")).toBe("apps/api");
  });
});

// ---- Against a real control plane

let a: AgentHarness;
let hosts: FakeGitHosts;
const publicHost: { refs: PublicRefs; calls: string[] } = {
  refs: { kind: "private" },
  calls: [],
};

beforeAll(async () => {
  a = await createAgentHarness("nz_ask_");
  const outside = a.h.services.http;
  a.h.services.http = (input, init) =>
    hosts.handles(String(input)) ? hosts.fetch(String(input), init) : outside(input, init);
});

afterAll(async () => {
  await a.drop();
});

beforeEach(async () => {
  await a.reset();
  hosts = new FakeGitHosts();
  publicHost.refs = { kind: "private" };
  publicHost.calls = [];
  configureAgent(a.h.services, {
    publicRepositories: {
      refs: async (url: string) => {
        publicHost.calls.push(url);
        return publicHost.refs;
      },
      inspect: async () => ({
        files: [{ path: "Dockerfile", type: "file" }],
        manifests: [{ path: "Dockerfile", content: "FROM nginx\n" }],
      }),
    },
  } as never);
});

async function owner() {
  const browser = await setUpNamedOwner(a.h);
  await saveModelKey(browser);
  return browser;
}

function repo(fullName: string, id: number, branches = ["main"]): FakeRepository {
  return {
    fullName,
    id,
    defaultBranch: "main",
    private: true,
    branches,
    files: { Dockerfile: "FROM nginx\n" },
    pushedAt: new Date(Date.UTC(2026, 10, 2) + id * 1000).toISOString(),
  };
}

async function connectGitea(browser: Browser, name = "Team Gitea") {
  const reply = await browser.post("/git-providers/gitea", {
    name,
    url: hosts.gitea.base,
    accessToken: hosts.gitea.accessToken,
  });
  expect(reply.status).toBe(201);
}

async function readyServer(browser: Browser, name: string): Promise<string> {
  const id = await addServer(a.h, browser, name);
  return id;
}

// biome-ignore lint/suspicious/noExplicitAny: tests read whatever was saved.
type Saved = { seq: number; type: string; data: any };

async function nextForm(turnId: string, after: string | null = null) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const turn = await a.db
      .selectFrom("agent_turn")
      .select("state")
      .where("id", "=", turnId)
      .executeTakeFirst();
    const events = (await savedEvents(a.db, turnId)) as Saved[];
    const form = events.filter((event) => event.type === "form.requested").at(-1);
    if (turn?.state === "waiting" && form && form.data.formId !== after) {
      // biome-ignore lint/suspicious/noExplicitAny: tests read whatever form was asked.
      return form.data as { formId: string; form: Record<string, any> };
    }
    if (turn && !["working", "waiting"].includes(turn.state)) {
      throw new Error(`the turn ended (${turn.state}): ${textOf(events)}`);
    }
    if (Date.now() > deadline) throw new Error(`no form on ${turnId}: ${textOf(events)}`);
    await Bun.sleep(20);
  }
}

const textOf = (events: Saved[]) =>
  events
    .filter((event) => event.type === "text")
    .map((event) => event.data.delta)
    .join("");

const rows = (events: Saved[]) =>
  events.filter((event) => event.type === "step.finished").map((event) => event.data);

async function choose(browser: Browser, turnId: string, formId: string, option: string) {
  const reply = await browser.post(`/agent/turns/${turnId}/forms/${formId}`, {
    outcome: "chosen",
    option,
  });
  expect(reply.status).toBe(202);
}

describe("a name that fits nothing, or more than one thing (62.1)", () => {
  async function twoWebs(browser: Browser) {
    const made: Record<string, string> = {};
    for (const name of ["shop", "blog"]) {
      const project = await makeProject(browser, name);
      const { service } = await makeService(browser, project.environments.development as string, {
        kind: "redis",
        name: "cache",
      });
      made[name] = service.id;
    }
    return made;
  }

  test("two services by that name: the person picks one, and the action goes on with it", async () => {
    const browser = await owner();
    const made = await twoWebs(browser);
    a.model.queue.push(call("read_service", { service: "cache" }), say("That's the blog's."));
    const sent = await send(browser, "how is the cache doing?");
    const asked = await nextForm(sent.turn.id);
    expect(asked.form).toMatchObject({
      kind: "picker",
      purpose: "service",
      title: "Which service do you mean?",
      options: [
        { value: made.shop, label: "cache (shop / development, on Nearzero host)" },
        { value: made.blog, label: "cache (blog / development, on Nearzero host)" },
      ],
    });
    await choose(browser, sent.turn.id, asked.formId, made.blog as string);
    await waitClosed(a.db, sent.turn.id);
    const done = rows((await savedEvents(a.db, sent.turn.id)) as Saved[]);
    expect(done.map((row) => [row.state, row.label])).toEqual([
      ["succeeded", "Asked for a service"],
      ["succeeded", expect.any(String)],
    ]);
    expect(done[1].target).toContain("cache");
    expect(JSON.stringify(a.model.turns.at(-1)?.body.messages.at(-1))).toContain("blog");
  });

  test("nothing by that name: a quiet row, and the Agent gets what there is", async () => {
    const browser = await owner();
    await twoWebs(browser);
    a.model.queue.push(call("read_service", { service: "payments" }), say("There's no payments."));
    const sent = await send(browser, "how is payments doing?");
    await waitClosed(a.db, sent.turn.id);
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(rows(events)).toEqual([expect.objectContaining({ state: "not_found" })]);
    expect(events.find((event) => event.type === "turn.finished")?.data.failedSteps).toBe(0);
    expect(JSON.stringify(a.model.turns.at(-1)?.body.messages.at(-1))).toContain(
      "cache (shop / development",
    );
  });
});

describe("an answer the action can't use as it is (63.5)", () => {
  test("a policy that is off is asked for after a choice too, on a yellow row", async () => {
    const browser = await owner();
    const made: string[] = [];
    for (const name of ["shop", "blog"]) {
      const project = await makeProject(browser, name, ["production"]);
      const { service } = await makeService(browser, project.environments.production as string, {
        kind: "redis",
        name: "cache",
      });
      made.push(service.id);
    }
    a.model.queue.push(call("deploy_service", { service: "cache" }), say("I need permission."));
    const sent = await send(browser, "deploy the cache");
    const asked = await nextForm(sent.turn.id);
    await choose(browser, sent.turn.id, asked.formId, made[1] as string);
    await waitClosed(a.db, sent.turn.id);
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(rows(events).map((row) => row.state)).toEqual(["succeeded", "needs_permission"]);
    const card = events.find((event) => event.type === "permission.needed");
    expect(card?.data).toMatchObject({ policy: "production", stepId: rows(events)[1].stepId });
    expect(events.find((event) => event.type === "turn.finished")?.data.failedSteps).toBe(0);
    const told = JSON.stringify(a.model.turns.at(-1)?.body.messages);
    expect(told).toContain("Refused by the workspace's Agent policies");
    const refused = await a.db
      .selectFrom("audit_event")
      .select("action")
      .where("action", "=", "agent.refused")
      .execute();
    expect(refused).toHaveLength(1);
  });

  test("words that are none of the projects reach the model instead of closing the card", async () => {
    const browser = await owner();
    await makeProject(browser, "shop");
    await makeProject(browser, "Shop");
    await readyServer(browser, "prod-1");
    a.model.queue.push(
      call("create_app_from_image", { project: "shop", name: "web", image: "nginx:alpine" }),
      say("I'll make Storefront first."),
    );
    const sent = await send(browser, "run nginx in shop");
    const asked = await nextForm(sent.turn.id);
    expect(asked.form.title).toBe("Which project do you mean?");
    const typed = await browser.post(`/agent/sessions/${sent.session.id}/messages`, {
      text: "a new project called Storefront",
    });
    expect(typed.body.turn.id).toBe(sent.turn.id);
    await waitClosed(a.db, sent.turn.id);
    const told = JSON.stringify(a.model.turns.at(-1)?.body.messages.at(-1));
    expect(told).toContain("Storefront");
    expect(told).toContain("nothing was done yet");
    expect(await a.db.selectFrom("service").select("id").execute()).toEqual([]);
  });

  test("talk at the project question creates nothing: it is a message of its own", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1)];
    await connectGitea(browser);
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    const sent = await send(browser, "deploy the acme/web repo");
    expect((await nextForm(sent.turn.id)).form.purpose).toBe("project");
    a.model.queue.push(say("Fine, I left it."));
    const next = await send(browser, "forget it", sent.session.id);
    expect(next.turn.id).not.toBe(sent.turn.id);
    await waitClosed(a.db, next.turn.id);
    const names = await a.db.selectFrom("project").select("name").execute();
    expect(names.map((row) => row.name)).toEqual(["shop"]);
  });
});

describe("the Agent's own question (62.1)", () => {
  test("it shows as buttons with no row; a button answers it, then words do, in the same turn", async () => {
    const browser = await owner();
    a.model.queue.push(
      call("ask_person", {
        question: "What should I do with web?",
        options: [
          { label: "Restart it", description: "A few seconds offline" },
          { label: "Leave it" },
        ],
      }),
      call("ask_person", {
        question: "When?",
        options: [{ label: "Now" }, { label: "Tonight" }],
      }),
      say("I'll wait until Friday."),
    );
    const sent = await send(browser, "web is slow, what now?");
    const first = await nextForm(sent.turn.id);
    expect(first.form).toMatchObject({
      kind: "picker",
      purpose: "choice",
      title: "What should I do with web?",
      options: [
        { value: "Restart it", label: "Restart it", description: "A few seconds offline" },
        { value: "Leave it", label: "Leave it" },
      ],
    });
    await choose(browser, sent.turn.id, first.formId, "Restart it");
    const second = await nextForm(sent.turn.id, first.formId);
    const typed = await browser.post(`/agent/sessions/${sent.session.id}/messages`, {
      text: "on Friday, after lunch",
    });
    expect(typed.status).toBe(202);
    expect(typed.body).toMatchObject({
      answered: { formId: second.formId },
      turn: { id: sent.turn.id },
    });
    await waitClosed(a.db, sent.turn.id);
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(rows(events)).toEqual([]);
    expect(events.filter((event) => event.type === "form.answered").map((e) => e.data)).toEqual([
      expect.objectContaining({ outcome: "chosen", asMessage: true }),
      expect.objectContaining({ label: "on Friday, after lunch", asMessage: true }),
    ]);
    const told = JSON.stringify(a.model.turns.at(-1)?.body.messages);
    expect(told).toContain('\\"answer\\": \\"Restart it\\"');
    expect(told).toContain("on Friday, after lunch");
    // Still one question and one turn.
    const turns = await a.db.selectFrom("agent_turn").select("id").execute();
    expect(turns).toHaveLength(1);
  });
});

describe("deploying from Git again (62.1)", () => {
  test("the model's deploy_repository shows the same pickers, with what is known skipped", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1), repo("acme/api", 2, ["main", "dev"])];
    await connectGitea(browser);
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    a.model.queue.push(call("deploy_repository", { repository: "api", project: "shop" }));
    const sent = await send(browser, "now the backend as well");
    const branch = await nextForm(sent.turn.id);
    expect(branch.form).toMatchObject({
      purpose: "branch",
      title: "Which branch of acme/api should I deploy?",
    });
    const typed = await browser.post(`/agent/sessions/${sent.session.id}/messages`, {
      text: "dev",
    });
    expect(typed.body.turn.id).toBe(sent.turn.id);
    const variables = await nextForm(sent.turn.id, branch.formId);
    expect(variables.form).toMatchObject({ kind: "variables", deploys: true });
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(rows(events).map((row) => row.label)).toEqual([
      "Listed repositories",
      "Inspected repository",
      "Created app",
    ]);
    expect(textOf(events)).toContain("Created **api** in **shop**");
    // Only one call to the model: the steps are Nearzero's own.
    expect(a.model.turns).toHaveLength(1);
  });

  test("the model goes on once its steps are over: the second repository, then the rest", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1), repo("acme/api", 2)];
    await connectGitea(browser);
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    const add = (repository: string) => ({ repository, project: "shop", deploy: false });
    a.model.queue.push(
      call("deploy_repository", add("acme/web")),
      call("deploy_repository", add("acme/api")),
      say("Both are in shop."),
    );
    const sent = await send(browser, "bring the web and the api repos into shop, don't start them");
    await waitClosed(a.db, sent.turn.id);
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(rows(events).filter((row) => row.label === "Created app")).toHaveLength(2);
    expect(textOf(events)).toEndWith("Both are in shop.");
    const services = await a.db.selectFrom("service").select("name").orderBy("name").execute();
    expect(services.map((row) => row.name)).toEqual(["api", "web"]);
    // It is told what the steps did.
    const told = JSON.stringify(a.model.turns.at(-1)?.body.messages);
    expect(told).toContain("Imported acme/web as web without deploying.");
  });

  test("a server that isn't there is never swapped for the only one that is", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1)];
    await connectGitea(browser);
    await makeProject(browser, "shop");
    const id = await readyServer(browser, "prod-1");
    a.model.queue.push(
      call("deploy_repository", { repository: "acme/web", project: "shop", server: "prod-2" }),
    );
    const sent = await send(browser, "put acme/web in shop on prod-2");
    const server = await nextForm(sent.turn.id);
    expect(server.form).toMatchObject({
      purpose: "server",
      title: "Which server should it run on?",
      options: [expect.objectContaining({ value: id, label: "prod-1" })],
    });
    expect(textOf((await savedEvents(a.db, sent.turn.id)) as Saved[])).toContain(
      'There\'s no server called "prod-2" that you can use, so pick one.',
    );
  });

  test("a project with a similar name is offered, never filled", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1)];
    await connectGitea(browser);
    await makeProject(browser, "blog");
    await makeProject(browser, "storefront");
    await readyServer(browser, "prod-1");
    a.model.queue.push(
      call("deploy_repository", { repository: "acme/web", project: "storefornt" }),
    );
    const sent = await send(browser, "put acme/web in storefornt");
    const project = await nextForm(sent.turn.id);
    expect(project.form.options.map((option: { label: string }) => option.label)).toEqual([
      "storefront",
      "blog",
    ]);
    expect(project.form.input).toMatchObject({ open: "New project", suggestion: "storefornt" });
  });

  test("a repository the list doesn't reach is found by its name", async () => {
    const browser = await owner();
    hosts.gitea.repositories = Array.from({ length: 230 }, (_, n) => repo(`acme/app-${n}x`, n + 1));
    await connectGitea(browser);
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    a.model.queue.push(call("deploy_repository", { repository: "acme/app-0x" }));
    const sent = await send(browser, "deploy the oldest one");
    expect((await nextForm(sent.turn.id)).form).toMatchObject({
      purpose: "project",
      title: "Which project should app-0x go in?",
    });
  });

  test("a repository that went away while the list showed is said, and the rest is asked", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1), repo("acme/api", 2)];
    await connectGitea(browser);
    a.model.queue.push(call("deploy_repository", {}));
    const sent = await send(browser, "get something from Git");
    const first = await nextForm(sent.turn.id);
    hosts.gitea.repositories = [repo("acme/api", 2)];
    await choose(browser, sent.turn.id, first.formId, "acme/web");
    const again = await nextForm(sent.turn.id, first.formId);
    expect(again.form.purpose).toBe("repository");
    const text = textOf((await savedEvents(a.db, sent.turn.id)) as Saved[]);
    expect(text).toContain("I couldn't open **acme/web**");
    expect(text).not.toContain("Something went wrong");
  });

  test("with the policy off, the model's deploy asks for the permission instead", async () => {
    const browser = await owner();
    const off = await browser.put("/workspace/agent-policies", {
      switches: { "services.import-git": false },
    });
    expect(off.status).toBe(200);
    a.model.queue.push(call("deploy_repository", {}), say("I need to import from Git."));
    const sent = await send(browser, "now the backend as well");
    await waitClosed(a.db, sent.turn.id);
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(events.some((event) => event.type === "permission.needed")).toBe(true);
    expect(rows(events)[0]).toMatchObject({ state: "needs_permission" });
  });

  test('"another deployment" asks where from, then for a new project by the typed name', async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1)];
    await connectGitea(browser);
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    const sent = await send(browser, "lets do another deployment");
    const repository = await nextForm(sent.turn.id);
    expect(repository.form).toMatchObject({
      purpose: "repository",
      input: { kind: "repository_link", button: "Use this link", open: "Paste a link" },
    });
    await choose(browser, sent.turn.id, repository.formId, "acme/web");
    const project = await nextForm(sent.turn.id, repository.formId);
    expect(project.form).toMatchObject({ purpose: "project", input: { kind: "project_name" } });
    const reply = await browser.post(`/agent/turns/${sent.turn.id}/forms/${project.formId}`, {
      outcome: "typed",
      text: "Storefront",
      label: "Storefront",
    });
    expect(reply.status).toBe(202);
    await nextForm(sent.turn.id, project.formId);
    const names = await a.db.selectFrom("project").select("name").orderBy("name").execute();
    expect(names.map((row) => row.name)).toEqual(["Storefront", "shop"]);
  });

  test("a generic name is refused in words and asked again; an existing one is used", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1)];
    await connectGitea(browser);
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    const sent = await send(browser, "deploy the acme/web repo");
    const project = await nextForm(sent.turn.id);
    const type = async (formId: string, text: string) => {
      const reply = await browser.post(`/agent/turns/${sent.turn.id}/forms/${formId}`, {
        outcome: "typed",
        text,
      });
      expect(reply.status).toBe(202);
    };
    await type(project.formId, "new project");
    const again = await nextForm(sent.turn.id, project.formId);
    expect(again.form.purpose).toBe("project");
    await type(again.formId, "Shop");
    await nextForm(sent.turn.id, again.formId);
    const names = await a.db.selectFrom("project").select("name").execute();
    expect(names).toHaveLength(1);
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(textOf(events)).toContain("doesn't say what the project is for");
  });
});

describe("where the code comes from (62.2)", () => {
  test("without an account: Connect buttons and a link's field; the link goes on without one", async () => {
    const browser = await owner();
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    publicHost.refs = { kind: "public", defaultBranch: "main", branches: ["main"] };
    const sent = await send(browser, "Deploy a Git repository");
    const connect = await nextForm(sent.turn.id);
    expect(connect.form.options.map((option: { label: string }) => option.label)).toEqual([
      "Connect GitHub",
      "Connect GitLab",
      "Connect Bitbucket",
      "Connect Gitea",
    ]);
    expect(connect.form.input).toMatchObject({ kind: "repository_link" });
    // "No need": it stays in the same steps and asks for the link.
    const no = await browser.post(`/agent/sessions/${sent.session.id}/messages`, {
      text: "no need to connect git provider",
    });
    expect(no.body.turn.id).toBe(sent.turn.id);
    const link = await nextForm(sent.turn.id, connect.formId);
    expect(link.form).toMatchObject({
      purpose: "repository",
      title: "Which public repository should I deploy?",
      options: [{ value: "accounts", label: "Connect a Git account" }],
    });
    const given = await browser.post(`/agent/sessions/${sent.session.id}/messages`, {
      text: "https://github.com/acme/site",
    });
    expect(given.body.turn.id).toBe(sent.turn.id);
    const project = await nextForm(sent.turn.id, link.formId);
    expect(project.form.title).toBe("Which project should site go in?");
    expect(publicHost.calls).toEqual(["https://github.com/acme/site.git"]);
    expect(a.model.turns).toHaveLength(0);
  });

  test("a link on the account's own host is its repository; a login in a link is never repeated", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1)];
    await connectGitea(browser);
    await makeProject(browser, "shop");
    const secret = "tok3nvalue99";
    a.model.queue.push(
      call("deploy_repository", { repository: `https://mia:${secret}@github.com/acme/web` }),
    );
    const sent = await send(browser, "deploy the link I sent");
    const repository = await nextForm(sent.turn.id);
    expect(repository.form.title).toBe("Choose the repository to deploy");
    const type = async (formId: string, text: string) => {
      const reply = await browser.post(`/agent/turns/${sent.turn.id}/forms/${formId}`, {
        outcome: "typed",
        text,
      });
      expect(reply.status).toBe(202);
      return nextForm(sent.turn.id, formId);
    };
    const ssh = await type(repository.formId, "git@github.com:acme/web.git");
    expect(ssh.form.purpose).toBe("repository");
    const project = await type(ssh.formId, `${hosts.gitea.base}/acme/web.git`);
    expect(project.form.title).toBe("Which project should web go in?");
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(textOf(events)).toContain("That link has a login in it");
    expect(textOf(events)).toContain("I can't use an SSH address here");
  });

  test("connecting a Git account is noticed by the open chat, once, and goes on with that account", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1), repo("acme/api", 2)];
    await connectGitea(browser, "First");
    const sent = await send(browser, "connect another gitea account");
    const connect = await nextForm(sent.turn.id);
    expect(connect.form.options).toEqual([
      expect.objectContaining({ value: "connect:gitea", label: "Connect Gitea" }),
      { value: "accounts", label: "Use a connected account" },
    ]);
    const watch = () => browser.post(`/agent/sessions/${sent.session.id}/connected`, {});
    // Opened again or asked with nothing new: the card stays.
    expect((await watch()).body).toEqual({ resumed: false });
    await browser.get(`/agent/sessions/${sent.session.id}`);
    expect((await nextForm(sent.turn.id)).formId).toBe(connect.formId);
    await connectGitea(browser, "Second");
    expect((await watch()).body).toEqual({ resumed: true });
    const repository = await nextForm(sent.turn.id, connect.formId);
    expect(repository.form.purpose).toBe("repository");
    const events = (await savedEvents(a.db, sent.turn.id)) as Saved[];
    expect(events.find((event) => event.type === "form.answered")?.data.label).toBe(
      "Connected Second",
    );
    expect((await watch()).body).toEqual({ resumed: false });
  });

  test("with several accounts, the one that has the named repository is found; a listing never fails", async () => {
    const browser = await owner();
    hosts.gitea.repositories = [repo("acme/web", 1)];
    await connectGitea(browser, "First");
    await connectGitea(browser, "Second");
    await makeProject(browser, "shop");
    await readyServer(browser, "prod-1");
    const sent = await send(browser, "deploy the acme/web repo");
    expect((await nextForm(sent.turn.id)).form.purpose).toBe("project");
    a.model.queue.push(
      call("list_repositories", {}),
      call("list_branches", { repository: "acme/web" }),
      say("One repository."),
    );
    const listed = await send(browser, "what can you see on Git?", sent.session.id);
    await waitClosed(a.db, listed.turn.id);
    const done = rows((await savedEvents(a.db, listed.turn.id)) as Saved[]);
    expect(done.map((row) => [row.state, row.label, row.target])).toEqual([
      ["succeeded", "Listed repositories", "1 repository"],
      ["succeeded", "Listed branches", "acme/web"],
    ]);
    // What it found is there to be drawn as a table, and the Agent is told not to write it out.
    const saved = (await savedEvents(a.db, listed.turn.id)) as Saved[];
    const found = saved.find((event) => event.type === "step.finished")?.data as {
      records?: { kind: string; rows: { name: string; account: string }[]; more: boolean };
    };
    expect(found.records).toMatchObject({ kind: "repositories", more: false });
    expect(found.records?.rows.map((row) => [row.name, row.account])).toEqual([
      ["acme/web", "First"],
      ["acme/web", "Second"],
    ]);
    expect(JSON.stringify(a.model.requests)).toContain("Never write the names out again");
  });
});
