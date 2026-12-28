import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { parseRunnerMessage } from "@nearzero/shared";
import { storable, storableJson, unstorablePath } from "../src/db/storable.ts";
import { DeployLog } from "../src/deploys/log.ts";
import {
  type AgentHarness,
  createAgentHarness,
  savedEvents,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./agent/support.ts";
import { setUpNamedOwner } from "./support/harness.ts";
import { makeProject, makeService } from "./support/projects.ts";

/**
 * Characters PostgreSQL can't keep (spec 63.8): a zero byte, and half of a character pair. What a
 * person sends is refused in words, never answered with "Something went wrong"; what a program
 * prints is kept without them.
 */

setDefaultTimeout(120_000);

describe("what can be kept", () => {
  test("a zero byte leaves a program's output, everything else stays", () => {
    expect(storable("a\0b\n\u0001 é 🚀")).toBe("ab\n\u0001 é 🚀");
    expect(storableJson({ log: "a\0b", list: ["x\0"] })).toBe('{"log":"ab","list":["x"]}');
    // An answer cut in the middle of an emoji.
    expect(storableJson({ text: "done 🚀".slice(0, -1) })).toBe('{"text":"done \ufffd"}');
    // Written out as text, it isn't the character.
    expect(JSON.parse(storableJson({ text: "\\u0000 and 🚀" }))).toEqual({
      text: "\\u0000 and 🚀",
    });
  });

  test("a request is told where it is", () => {
    expect(unstorablePath({ name: "web", tags: ["a", "b"] })).toBeNull();
    expect(unstorablePath({ name: "🚀 web" })).toBeNull();
    expect(unstorablePath({ settings: { image: "ngi\0nx" } })).toBe("settings.image");
    expect(unstorablePath({ tags: ["a", "\ud800"] })).toBe("tags.1");
    expect(unstorablePath("a\0")).toBe("");
  });

  test("a server's message is read without it", () => {
    const message = parseRunnerMessage(
      JSON.stringify({
        type: "result",
        commandId: "c-1",
        ok: true,
        data: { text: "exit 1: \0\0ELF" },
      }),
    );
    expect(JSON.stringify(message)).toContain("exit 1: ELF");
  });
});

let a: AgentHarness;
beforeAll(async () => {
  a = await createAgentHarness("nz_hidden_");
});
afterAll(async () => {
  await a.drop();
});
beforeEach(async () => {
  await a.reset();
});

describe("what a person sends", () => {
  test("an address with one names nothing; a search with one can't be read", async () => {
    const browser = await setUpNamedOwner(a.h);
    for (const path of [
      "/workspaces/by-slug/a%00b",
      "/workspace/members/a%00b/access",
      "/projects/a%00b",
      "/services/a%00b",
    ]) {
      const reply = await browser.get(path);
      expect([path, reply.status, reply.body.error?.code]).toEqual([path, 404, "not_found"]);
    }
    for (const path of ["/workspace/invitations/a%00b", "/workspace/roles/a%00b"]) {
      expect([path, (await browser.delete(path)).status]).toEqual([path, 404]);
    }
    const search = await browser.get("/agent/sessions?search=a%00b");
    expect([search.status, search.body.error.code]).toEqual([400, "invalid_request"]);
    // Two characters that only look like it are a name like any other.
    expect((await browser.get("/agent/sessions?search=a%2500b")).status).toBe(200);
  });

  test("a body with one is refused and says which field, whatever it was for", async () => {
    const browser = await setUpNamedOwner(a.h);
    const project = await makeProject(browser, "shop");
    for (const bad of ["sho\0p", "sho\ud800p"]) {
      for (const [method, path, body, field] of [
        ["post", "/projects", { name: bad }, "name"],
        ["patch", `/projects/${project.projectId}`, { description: bad }, "description"],
        ["patch", "/workspace", { name: bad }, "name"],
        ["post", "/workspaces", { name: bad }, "name"],
        ["post", "/agent/messages", { text: bad }, "text"],
        ["post", "/workspace/roles", { name: bad, permissions: [] }, "name"],
      ] as const) {
        const reply = await browser[method](path, body);
        expect([path, reply.status, reply.body.error.code]).toEqual([path, 400, "invalid_request"]);
        expect(reply.body.error.fields[field]).toContain("hidden character");
      }
    }
    expect((await browser.post("/projects", { name: "Café 🚀" })).status).toBe(201);
  });
});

describe("what a program prints", () => {
  test("a deploy's log keeps the line without it", async () => {
    const browser = await setUpNamedOwner(a.h);
    const project = await makeProject(browser, "shop");
    const { service } = await makeService(browser, project.environments.development as string, {
      kind: "redis",
      name: "cache",
    });
    const { id } = await a.db
      .insertInto("deployment")
      .values({
        service_id: service.id,
        workspace_id: (await a.db.selectFrom("workspace").select("id").executeTakeFirstOrThrow())
          .id,
        service_kind: "redis",
        service_name: "cache",
        app_name: "cache",
        project_name: "shop",
        environment_name: "development",
        server_name: "",
        title: "Deploy",
        trigger: "manual",
        status: "building",
      } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    const log = await DeployLog.open(a.db, id);
    log.output("step 1\n\0\u0001binary\0 output\nstep 2\n");
    await log.flush();
    const rows = await a.db
      .selectFrom("deployment_log")
      .select("text")
      .where("deployment_id", "=", id)
      .orderBy("seq")
      .execute();
    expect(rows.map((row) => row.text).join("")).toBe("step 1\n\u0001binary output\nstep 2\n");
  });

  test("the Agent's answer goes on with one in it", async () => {
    const browser = await setUpNamedOwner(a.h);
    await saveModelKey(browser);
    a.model.queue.push(say("The log says \0ELF\ud83d."));
    const sent = await send(browser, "what does the log say?");
    await waitClosed(a.db, sent.turn.id);
    const events = await savedEvents(a.db, sent.turn.id);
    expect(events.find((event) => event.type === "turn.finished")?.data).toMatchObject({
      state: "finished",
    });
    expect(JSON.stringify(events)).toContain("The log says ELF");
  });
});
