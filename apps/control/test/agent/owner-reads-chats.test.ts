import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { AGENT_LIMITS, AGENT_MESSAGES } from "@nearzero/shared";
import type { Browser } from "../support/harness.ts";
import { personIdOf, setUpNamedOwner } from "../support/harness.ts";
import { addMember, workspaceIdOf } from "../support/projects.ts";
import {
  type AgentHarness,
  call,
  createAgentHarness,
  follow,
  saveModelKey,
  say,
  send,
  waitClosed,
  waitState,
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

  test("the list names everyone whose chats can be read, and shows one person's at a time (61.1)", async () => {
    const mia_id = await personIdOf(a.h, "mia@example.com");
    const leo_id = await personIdOf(a.h, "leo@example.com");
    const people = (body: { people: { id: string }[] }) => body.people.map((item) => item.id);
    const list = (await owner.get("/agent/sessions")).body;
    expect(people(list).sort()).toEqual([mia_id, leo_id].sort());
    expect(people((await leo.get("/agent/sessions")).body)).toEqual([]);
    const hers = (await owner.get(`/agent/sessions/others?person=${mia_id}`)).body;
    expect(hers.more).toBe(false);
    expect(others(hers)).toEqual([chat.sessionId]);
    // Page after page of one person's, and none of anybody else's among them.
    let page = (await owner.get(`/agent/sessions/others?person=${leo_id}`)).body;
    const seen: string[] = [];
    for (;;) {
      expect(
        new Set(page.shared.map((item: { author: { id: string } }) => item.author.id)),
      ).toEqual(new Set([leo_id]));
      seen.push(...others(page));
      if (!page.more) break;
      const last = page.shared.at(-1);
      const at = encodeURIComponent(last.lastMessageAt ?? last.createdAt);
      page = (await owner.get(`/agent/sessions/others?person=${leo_id}&at=${at}&after=${last.id}`))
        .body;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(AGENT_LIMITS.sessionsListed * 2 + 4);
    // Asking for a person's gives nobody more than they may read.
    expect(others((await leo.get(`/agent/sessions/others?person=${mia_id}`)).body)).toEqual([]);
    expect(others((await owner.get("/agent/sessions/others?person=nonsense")).body)).toEqual([]);
  });

  test("a chat is unread until its author saw its last answer or question (62.6)", async () => {
    a.model.queue.push(say("It is up."));
    const sent = await send(mia, "Is the shop up?");
    await waitClosed(a.db, sent.turn.id);
    const at = `/agent/sessions/${sent.session.id}`;
    const unread = async () => {
      const { sessions } = (await mia.get("/agent/sessions")).body;
      return sessions.find((item: { id: string }) => item.id === sent.session.id).unread;
    };
    expect(await unread()).toBe(true);
    // Loading it isn't reading it: the page loads a chat when the pointer passes over its name.
    expect((await mia.get(at)).body.session.unread).toBe(true);
    expect(await unread()).toBe(true);
    // An owner looking at it leaves it unread for its author, and has no news of their own in it.
    expect((await owner.get(at)).body.session.unread).toBe(false);
    const { news } = (await mia.get(at)).body.session;
    expect(news).toBe(sent.turn.id);
    expect((await owner.post(`${at}/read`, { news })).status).toBe(403);
    expect((await leo.post(`${at}/read`, { news })).status).toBe(404);
    // A turn of another chat says nothing about this one.
    await mia.post(`${at}/read`, { news: chat.turnId });
    expect(await unread()).toBe(true);
    const read = await mia.post(`${at}/read`, { news });
    expect(read.body.session.unread).toBe(false);
    expect(await unread()).toBe(false);
    // The next answer is news again.
    a.model.queue.push(say("Still up."));
    const next = await send(mia, "And now?", sent.session.id);
    await waitClosed(a.db, next.turn.id);
    expect(await unread()).toBe(true);
    // So is a question that waits, until it was seen; answering it isn't what takes the dot away.
    a.model.queue.push(
      call("ask_person", {
        question: "Restart it?",
        options: [{ label: "Restart it" }, { label: "Leave it" }],
      }),
    );
    const asked = await send(mia, "It feels slow", sent.session.id);
    await waitState(a.db, asked.turn.id, "waiting");
    const waiting = (await mia.get(at)).body.session;
    expect(waiting).toMatchObject({ state: "waiting", unread: true });
    expect(waiting.news).toStartWith(`${asked.turn.id}/`);
    await mia.post(`${at}/read`, { news: next.turn.id });
    expect(await unread()).toBe(true);
    await mia.post(`${at}/read`, { news: waiting.news });
    expect((await mia.get(at)).body.session).toMatchObject({ state: "waiting", unread: false });
    await mia.post(`/agent/turns/${asked.turn.id}/stop`);
    await waitClosed(a.db, asked.turn.id);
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
