import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { TEMPLATES } from "../../src/templates/catalog.ts";
import { type Browser, setUpNamedOwner } from "../support/harness.ts";
import { addServer, makeProject } from "../support/projects.ts";
import {
  type AgentHarness,
  call,
  createAgentHarness,
  follow,
  saveModelKey,
  say,
  send,
} from "./support.ts";

/** The Agent and the templates (spec 56.6): it lists them and creates one, and sees no password. */

setDefaultTimeout(400_000);

let a: AgentHarness;

beforeAll(async () => {
  a = await createAgentHarness("nz_w1_tp_");
});

afterAll(async () => {
  await a.drop();
});

beforeEach(async () => {
  await a.reset();
});

function results(): string[] {
  const body = a.model.turns.at(-1)?.body;
  return (body?.messages ?? [])
    .filter((message: { role: string }) => message.role === "tool")
    .map((message: { content: string }) => message.content);
}

async function rows(browser: Browser, text: string) {
  const sent = await send(browser, text);
  const events = await follow(a.h, browser, sent.turn.id);
  return events.filter((event) => event.type === "step.finished").map((event) => event.data);
}

describe("templates (spec 56.6)", () => {
  test("it lists them, creates one without deploying it, and never sees a password", async () => {
    const browser = await setUpNamedOwner(a.h);
    await saveModelKey(browser);
    await makeProject(browser, "shop");
    await addServer(a.h, browser, "prod-1");
    const where = { project: "shop", server: "prod-1" };
    a.model.queue.push(
      call("list_templates"),
      call("create_from_template", { ...where, template: "Uptime Kuma" }),
      call("create_from_template", { ...where, template: "paperless-ngx", name: "Papers" }),
      call("create_from_template", { ...where, template: "Something Else" }),
      say("Done."),
    );
    const finished = await rows(browser, "put uptime kuma and paperless in shop");
    expect(finished.map((row) => row.state)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
      "not_found",
    ]);
    const [list, kuma, papers, unknown] = results();
    expect(JSON.parse(list as string).templates).toHaveLength(TEMPLATES.length);
    expect(kuma).toContain("Open it to make your administrator account.");
    expect(papers).toContain("ADMIN_PASSWORD from Variables");
    // This install gives no automatic hostnames, so an app that needs its address says so.
    expect(papers).toContain("Add a domain under Domains, then deploy.");
    expect(kuma).not.toContain("Add a domain");
    expect(unknown).toContain("Vaultwarden");

    const services = await a.db
      .selectFrom("service")
      .select(["id", "name", "kind", "status"])
      .orderBy("name")
      .execute();
    expect(services.map(({ name, kind, status }) => ({ name, kind, status }))).toEqual([
      { name: "Papers", kind: "compose", status: "idle" },
      { name: "Uptime Kuma", kind: "compose", status: "idle" },
    ]);
    expect(await a.db.selectFrom("deployment").select("id").execute()).toEqual([]);
    const revealed = await browser.post(`/services/${services[0]?.id}/variables/reveal`, {});
    const values = (revealed.body.rows as { value: string }[]).map((row) => row.value);
    expect(values).toHaveLength(3);
    const told = JSON.stringify(a.model.turns.map((turn) => turn.body));
    for (const value of values) expect(told).not.toContain(value);
  });
});
