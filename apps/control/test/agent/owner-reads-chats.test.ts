import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { AGENT_LIMITS, AGENT_MESSAGES } from "@nearzero/shared";
import type { Browser } from "../support/harness.ts";
import { personIdOf, setUpNamedOwner } from "../support/harness.ts";
import { addMember, workspaceIdOf } from "../support/projects.ts";
import {
  type AgentHarness,
  createAgentHarness,
  follow,
  saveModelKey,
  say,
  send,
  waitClosed,
} from "./support.ts";

/**
 * Spec 60.7: a workspace's owners read every chat in it, shared or not. They only read: sending,
 * renaming, sharing, stopping and deleting stay with the person who started it. Admins, members
 * and other workspaces' owners still see only what is theirs or shared.
 */

setDefaultTimeout(400_000);

let a: AgentHarness;
let owner: Browser;
let admin: Browser;
let mia: Browser;
let leo: Browser;
let chat = { sessionId: "", turnId: "", fileId: "" };

const others = (body: { shared: { id: string }[] }) => body.shared.map((item) => item.id);

beforeAll(async () => {
  a = await createAgentHarness();
  owner = await setUpNamedOwner(a.h);
  await saveModelKey(owner);
  admin = await addMember(a.h, owner, "ada@example.com", { role: "admin" });
  mia = await addMember(a.h, owner, "mia@example.com");
  leo = await addMember(a.h, owner, "leo@example.com");
  const file = await mia.request(
    "POST",
    "/agent/files?name=notes.txt",
    new TextEncoder().encode("the plan for Friday"),
    { "content-type": "text/plain" },
  );
  expect(file.status).toBe(201);
  // Not sent yet: only the person who attached it opens it, an owner included.
  expect((await owner.get(`/agent/files/${file.body.file.id}`)).status).toBe(404);
  a.model.queue.push(say("Fridays are quiet."));
  const sent = await send(mia, "When should we deploy?", undefined, {
    fileIds: [file.body.file.id],
  });
  await waitClosed(a.db, sent.turn.id);
  chat = { sessionId: sent.session.id, turnId: sent.turn.id, fileId: file.body.file.id };
});

afterAll(async () => {
  await a.drop();
});

describe("a workspace's owners read every chat in it (spec 60.7)", () => {
  test("the owner finds a member's private chat in the list and reads it; nobody else does", async () => {
    const list = await owner.get("/agent/sessions");
    expect(list.body.everyChat).toBe(true);
    expect(list.body.sessions.map((item: { id: string }) => item.id)).not.toContain(chat.sessionId);
    const listed = list.body.shared.find((item: { id: string }) => item.id === chat.sessionId);
    expect(listed).toMatchObject({
      mine: false,
      shared: false,
      author: { id: await personIdOf(a.h, "mia@example.com") },
    });
    const seen = await owner.get(`/agent/sessions/${chat.sessionId}`);
    expect(seen.status).toBe(200);
    expect(seen.body.turns[0].message.text).toBe("When should we deploy?");
    expect(seen.body.turns[0].answerText).toBe("Fridays are quiet.");
    expect(seen.body.turns[0].canEdit).toBe(false);
    expect(seen.body.turns[0].canRetry).toBe(false);
    expect((await owner.get(`/agent/files/${chat.fileId}`)).status).toBe(200);
    expect((await leo.get(`/agent/files/${chat.fileId}`)).status).toBe(404);
    const streamed = await follow(a.h, owner, chat.turnId);
    expect(streamed.some((event) => event.type === "text")).toBe(true);
    for (const reader of [admin, leo]) {
      const own = await reader.get("/agent/sessions");
      expect(own.body.everyChat).toBe(false);
      expect(others(own.body)).not.toContain(chat.sessionId);
      expect(others((await reader.get("/agent/sessions/others")).body)).not.toContain(
        chat.sessionId,
      );
      expect((await reader.get(`/agent/sessions/${chat.sessionId}`)).status).toBe(404);
      expect((await reader.get(`/agent/turns/${chat.turnId}/events`)).status).toBe(404);
    }
  });

  test("the owner only reads: every change is refused, and nothing changed", async () => {
    const at = `/agent/sessions/${chat.sessionId}`;
    const refused = [
      await owner.post(`${at}/messages`, { text: "Deploy it now" }),
      await owner.patch(at, { title: "Mine now" }),
      await owner.post(`${at}/share`, { shared: true }),
      await owner.delete(at),
      await owner.post(`/agent/turns/${chat.turnId}/stop`),
      await owner.post(`/agent/turns/${chat.turnId}/permission`, { policy: "deployments" }),
    ];
    for (const answer of refused) {
      expect([400, 403]).toContain(answer.status);
      expect(answer.body.error.message).not.toContain("doesn't exist");
    }
    const seen = await mia.get(at);
    expect(seen.status).toBe(200);
    expect(seen.body.session).toMatchObject({ mine: true, shared: false });
    expect(seen.body.session.title).not.toBe("Mine now");
  });

  test("a chat no longer shared says who still reads it", async () => {
    const at = `/agent/sessions/${chat.sessionId}/share`;
    expect((await mia.post(at, { shared: true })).body.message).toBe(AGENT_MESSAGES.shared);
    expect(others((await leo.get("/agent/sessions")).body)).toContain(chat.sessionId);
    expect((await mia.post(at, { shared: false })).body.message).toBe(
      AGENT_MESSAGES.unsharedOwners,
    );
    expect(others((await leo.get("/agent/sessions")).body)).not.toContain(chat.sessionId);
    // The only owner's own chat: nobody else reads it.
    a.model.queue.push(say("Yes."));
    const own = await send(owner, "Is it up?");
    await waitClosed(a.db, own.turn.id);
    await owner.post(`/agent/sessions/${own.session.id}/share`, { shared: true });
    expect(
      (await owner.post(`/agent/sessions/${own.session.id}/share`, { shared: false })).body.message,
    ).toBe(AGENT_MESSAGES.unshared);
    expect((await mia.get(`/agent/sessions/${own.session.id}`)).status).toBe(404);
  });

  test("every one of them can be reached, page after page, and empty ones are left out", async () => {
    const workspaceId = await workspaceIdOf(owner);
    const authorId = await personIdOf(a.h, "leo@example.com");
    const made = await a.db
      .insertInto("agent_session")
      .values(
        Array.from({ length: AGENT_LIMITS.sessionsListed * 2 + 5 }, (_, index) => ({
          workspace_id: workspaceId,
          author_id: authorId,
          title: `Chat ${index}`,
          // Many in the same moment: the id settles the order.
          last_message_at: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(index / 10))),
        })),
      )
      .returning("id")
      .execute();
    const empty = await leo.post("/agent/sessions", {});
    const first = (await owner.get("/agent/sessions")).body;
    expect(first.shared.length).toBe(AGENT_LIMITS.sessionsListed);
    expect(first.moreShared).toBe(true);
    const seen: string[] = others(first);
    let last = first.shared.at(-1);
    // The last chat shown is deleted before the next ones are asked for: they still come.
    expect((await leo.delete(`/agent/sessions/${last.id}`)).status).toBe(200);
    for (let more = true; more; ) {
      const at = encodeURIComponent(last.lastMessageAt ?? last.createdAt);
      const next = await owner.get(`/agent/sessions/others?at=${at}&after=${last.id}`);
      expect(next.status).toBe(200);
      seen.push(...others(next.body));
      last = next.body.shared.at(-1);
      more = next.body.more;
    }
    expect(new Set(seen).size).toBe(seen.length);
    for (const { id } of made) expect(seen).toContain(id);
    expect(seen).toContain(chat.sessionId);
    expect(seen).not.toContain(empty.body.session.id);
    for (const query of ["at=2026-01-01&after=nonsense", `at=nonsense&after=${seen[0]}`]) {
      expect((await owner.get(`/agent/sessions/others?${query}`)).body).toEqual({
        shared: [],
        more: false,
      });
    }
  });

  test("a former member's chats stay readable, and another workspace's owner reads none", async () => {
    const elsewhere = await addMember(a.h, owner, "zoe@example.com");
    a.model.queue.push(say("Noted."));
    const sent = await send(elsewhere, "Remember the port is 8080");
    await waitClosed(a.db, sent.turn.id);
    const personId = await personIdOf(a.h, "zoe@example.com");
    expect((await owner.delete(`/workspace/members/${personId}`)).status).toBe(200);
    const seen = await owner.get(`/agent/sessions/${sent.session.id}`);
    expect(seen.status).toBe(200);
    expect(seen.body.turns[0].message.text).toBe("Remember the port is 8080");
    // In another workspace of theirs, the owner reads that one's chats and not this one's.
    const made = await owner.post("/workspaces", { name: "Side project" });
    expect(made.status).toBe(201);
    await owner.post(`/workspaces/${made.body.workspace.id}/switch`);
    const list = await owner.get("/agent/sessions");
    expect(list.body.everyChat).toBe(true);
    expect(others(list.body)).toEqual([]);
    expect((await owner.get(`/agent/sessions/${sent.session.id}`)).status).toBe(404);
  });
});
