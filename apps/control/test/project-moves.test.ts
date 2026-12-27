import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { MOVING_REFUSAL } from "@nearzero/shared";
import { sql } from "kysely";
import { silentLogger } from "../src/log.ts";
import { reviveMoves } from "../src/project-moves/runs.ts";
import { moveTimes } from "../src/project-moves/store.ts";
import { privateKeyContext } from "../src/ssh-keys/keys.ts";
import { addMemberThroughInvitation } from "./support/harness.ts";
import {
  act,
  copy,
  eventually,
  gateOn,
  h,
  over,
  owner,
  plan,
  push,
  service,
  shop,
  start,
  useMoves,
  viewOf,
  worker,
} from "./support/project-moves.ts";
import { addMember, makeProject, makeService } from "./support/projects.ts";

/**
 * Moving a project to another workspace (spec 55), against the database and pretend servers that
 * hold data: what the plan says, what arrives, what is put back when it fails or is cancelled,
 * and that nothing pushed meanwhile is lost. What changes hands with it is in
 * project-moves-switch.test.ts.
 */

setDefaultTimeout(60_000);
useMoves();

describe("moving a project to another workspace (spec 55)", () => {
  test("copies its data to a server there and runs it, and leaves the old data", async () => {
    const s = await shop();
    const read = await plan(s);
    // Nothing else runs on the server, so it comes along unless someone chooses otherwise.
    expect(read.servers).toEqual([
      expect.objectContaining({ id: s.from.id, way: "bring", bringRefusal: null, services: 2 }),
    ]);
    const copied = await plan(s, copy(s));
    expect(copied.blockers).toEqual([]);
    expect(copied.canMove).toBe(true);
    expect(copied.downtime).toBe(true);
    expect(copied.copyBytes).toBe(
      [...s.from.data.values()].reduce((sum, item) => sum + item.text.length, 0),
    );

    const id = await start(s, copy(s));
    const move = await over(id);
    expect(move.error).toBeNull();
    expect(move.state).toBe("done");
    expect(move.items.map((item: { state: string }) => item.state)).toEqual(["done", "done"]);
    for (const [name, item] of s.from.data) expect(s.to.data.get(name)?.text).toBe(item.text);
    for (const id of [s.web, s.db]) {
      expect(s.from.runner.serviceContainers(id)).toEqual([]);
      expect(s.to.running(id)).toBe(1);
      expect(await service(id)).toMatchObject({
        workspace_id: s.studio,
        server_id: s.to.id,
        status: "running",
        moving_id: null,
      });
    }
    // The old volumes stay until someone removes them, and the move says so.
    expect(s.from.runner.volumes.size).toBe(2);
    expect(move.notes.join(" ")).toContain("The old data is still on old-1");

    // Gone from the first workspace, there in the second one.
    expect((await owner.get(`/projects/${s.projectId}`)).status).toBe(404);
    expect((await owner.get(`/services/${s.web}`)).status).toBe(404);
    await act(s.studio);
    expect((await owner.get(`/projects/${s.projectId}`)).body.project).toMatchObject({
      name: "Shop",
      serviceCount: 2,
      moving: false,
    });
    expect(s.to.runner.serviceContainers(s.web)[0]?.env.GREETING).toBe("hello");
    const actions = (
      await h.test.db.selectFrom("audit_event").select(["action", "workspace_id"]).execute()
    ).filter((row) => row.action.startsWith("project.move"));
    expect(actions).toEqual(
      expect.arrayContaining([
        { action: "project.move-started", workspace_id: s.home },
        { action: "project.moved-out", workspace_id: s.home },
        { action: "project.moved-in", workspace_id: s.studio },
      ]),
    );
  });

  test("removes the old data when that was asked for and everything runs", async () => {
    const s = await shop();
    const move = await over(await start(s, { ...copy(s), deleteOld: true }));
    expect(move.state).toBe("done");
    expect(s.from.runner.volumes.size).toBe(0);
    expect(s.to.runner.volumes.size).toBe(2);
    expect(move.notes.join(" ")).not.toContain("old data");
  });

  test("a server that is the project's alone comes along, and nothing stops", async () => {
    const s = await shop();
    const before = [...s.from.runner.containers.keys()];
    const move = await over(await start(s, { servers: { [s.from.id]: { way: "bring" } } }));
    expect(move).toMatchObject({ state: "done", error: null, notes: [] });
    expect([...s.from.runner.containers.keys()]).toEqual(before);
    expect(s.from.runner.commandsOf("container.stop")).toEqual([]);
    const server = await h.test.db
      .selectFrom("server as s")
      .innerJoin("ssh_key as k", "k.id", "s.ssh_key_id")
      .select(["s.workspace_id", "k.workspace_id as key_workspace", "k.private_key_sealed", "k.id"])
      .where("s.id", "=", s.from.id)
      .executeTakeFirstOrThrow();
    expect(server).toMatchObject({ workspace_id: s.studio, key_workspace: s.studio });
    expect(
      h.services.secrets.open(server.private_key_sealed, privateKeyContext(s.studio, server.id)),
    ).toEqual({ ok: true, value: "key of old-1" });
    expect((await owner.get(`/servers/${s.from.id}`)).status).toBe(404);
    await act(s.studio);
    expect((await owner.get(`/servers/${s.from.id}`)).status).toBe(200);
  });

  test("a copy that fails puts everything back and moves nothing", async () => {
    const s = await shop();
    s.to.refuses.push("This server's disk is full.");
    const move = await over(await start(s, copy(s)));
    expect(move.state).toBe("failed");
    expect(move.error).toContain("This server's disk is full.");
    expect(move.message).toBe("Nothing was moved.");
    for (const id of [s.web, s.db]) {
      expect(s.from.running(id)).toBe(1);
      expect(await service(id)).toMatchObject({
        workspace_id: s.home,
        server_id: s.from.id,
        status: "running",
        moving_id: null,
      });
    }
    expect(s.to.runner.volumes.size).toBe(0);
    expect(s.to.runner.containers.size).toBe(0);
    // It can be tried again at once.
    expect((await plan(s, copy(s))).blockers).toEqual([]);
  });

  test("a lost connection is tried again", async () => {
    const s = await shop();
    s.to.refuses.push("The copy lost its connection: read ECONNRESET");
    const move = await over(await start(s, copy(s)));
    expect(move.state).toBe("done");
  });

  test("cancelling while it copies starts everything again", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    expect(s.from.running(s.web)).toBe(0);
    const reply = await owner.post(`/project-moves/${id}/cancel`);
    expect(reply.status).toBe(200);
    expect(reply.body.move).toMatchObject({ canCancel: false, cancelling: true });
    open();
    const move = await over(id);
    expect(move).toMatchObject({ state: "cancelled", error: null });
    expect(s.from.running(s.web)).toBe(1);
    expect(s.from.running(s.db)).toBe(1);
    expect((await service(s.web)).workspace_id).toBe(s.home);
    const late = await owner.post(`/project-moves/${id}/cancel`);
    expect(late.status).toBe(200);
  });

  test("nothing in it changes meanwhile, and its servers are left alone", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    expect((await owner.get(`/projects/${s.projectId}`)).body.project).toMatchObject({
      moving: true,
      moveId: id,
      can: { update: false, delete: false, move: false },
    });
    expect((await owner.get(`/services/${s.web}`)).status).toBe(200);
    const refused = [
      await owner.patch(`/projects/${s.projectId}`, { name: "Other" }),
      await owner.post(`/services/${s.web}/deployments`, {}),
      await owner.post(`/services/${s.web}/stop`, {}),
      await owner.put(`/services/${s.web}/variables`, { text: "A=1\n" }),
      await owner.post(`/projects/${s.projectId}/environments`, { name: "production" }),
      await owner.post(`/environments/${s.environmentId}/services`, {
        kind: "application",
        name: "late",
        serverId: s.from.id,
      }),
      await owner.post(`/projects/${s.projectId}/delete`, {
        confirm: "Shop",
        fingerprint: "0123456789",
      }),
    ];
    expect(refused.map((reply) => [reply.status, reply.body.error?.message])).toEqual(
      refused.map(() => [409, MOVING_REFUSAL]),
    );
    const restart = await owner.post(`/servers/${s.from.id}/restart`, {});
    expect(restart.status).toBe(409);
    expect(restart.body.error.message).toContain("A project is being moved from or to old-1");
    open();
    expect((await over(id)).state).toBe("done");
  });

  test("a push that comes meanwhile is deployed there, with its commit", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    await push(s.web, "feedfacefeedfacefeedfacefeedfacefeedface");
    open();
    expect((await over(id)).state).toBe("done");
    const newest = await h.test.db
      .selectFrom("deployment")
      .select(["commit_hash", "trigger", "status", "workspace_id"])
      .where("service_id", "=", s.web)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    expect(newest).toEqual({
      commit_hash: "feedfacefeedfacefeedfacefeedfacefeedface",
      trigger: "push",
      status: "active",
      workspace_id: s.studio,
    });
  });

  test("a push that comes while a move fails is deployed where it stayed", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    s.to.refuses.push("This server's disk is full.");
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    await push(s.web, "feedfacefeedfacefeedfacefeedfacefeedface");
    open();
    expect((await over(id)).state).toBe("failed");
    await eventually("the push's deploy", async () => {
      const row = await h.test.db
        .selectFrom("deployment")
        .select(["status"])
        .where("service_id", "=", s.web)
        .where("commit_hash", "=", "feedfacefeedfacefeedfacefeedfacefeedface")
        .executeTakeFirst();
      return row?.status === "active";
    });
    expect((await service(s.web)).workspace_id).toBe(s.home);
  });

  test("a server that goes away is waited for", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    s.from.runner.disconnect();
    s.to.runner.disconnect();
    open();
    await eventually("the wait", async () => (await viewOf(id)).waitingFor);
    await s.to.runner.reconnect();
    await s.from.runner.reconnect();
    const move = await over(id);
    expect(move).toMatchObject({ state: "done", waitingFor: null });
  });

  test("a server that stays away ends it, and what stopped starts once it is back", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    s.to.runner.disconnect();
    open();
    await eventually("the wait", async () => (await viewOf(id)).waitingFor);
    moveTimes.waitMs = 50;
    const move = await over(id);
    expect(move.state).toBe("failed");
    expect(move.error).toContain("wasn't reachable for half an hour");
    expect(s.from.running(s.web)).toBe(1);
    expect(s.from.running(s.db)).toBe(1);
    expect(move.notes.join(" ")).toContain("Part of the copy may still be on new-1");
  });

  test("Nearzero stopping in the middle goes on afterwards", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    await worker.stop({ graceMs: 10 });
    open();
    await sql`update job set state = 'queued', run_at = now(), locked_by = null, locked_until = null where kind = 'project.move'`.execute(
      h.test.db,
    );
    worker.start();
    const move = await over(id);
    expect(move).toMatchObject({ state: "done", error: null });
    expect(s.to.running(s.web)).toBe(1);
    expect(s.to.running(s.db)).toBe(1);
  });

  test("a move whose job gave up puts everything back", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await eventually("the copy", async () => (await viewOf(id)).phase === "copying");
    await worker.stop({ graceMs: 10 });
    open();
    await sql`update job set state = 'failed', locked_by = null, locked_until = null where kind = 'project.move'`.execute(
      h.test.db,
    );
    await reviveMoves(h.test.db, silentLogger);
    worker.start();
    const move = await over(id);
    expect(move).toMatchObject({ state: "failed", error: "Nearzero had to give up on this move." });
    expect(s.from.running(s.web)).toBe(1);
    expect((await service(s.web)).moving_id).toBeNull();
  });

  test("only an owner or admin of both workspaces can, with the name typed", async () => {
    const s = await shop();
    const { fingerprint } = await plan(s, copy(s));
    const body = { workspaceId: s.studio, ...copy(s), fingerprint, confirm: "Shop" };
    const wrong = await owner.post(`/projects/${s.projectId}/move`, { ...body, confirm: "shop" });
    expect(wrong.status).toBe(400);
    const old = await owner.post(`/projects/${s.projectId}/move`, {
      ...body,
      fingerprint: "somethingelse",
    });
    expect(old.status).toBe(409);
    const admin = await addMemberThroughInvitation(h, owner, "maya@example.com", { role: "admin" });
    const targets = (await admin.get(`/projects/${s.projectId}/move-targets`)).body.targets;
    expect(targets.map((item: { id: string }) => item.id)).not.toContain(s.studio);
    const elsewhere = await admin.post(`/projects/${s.projectId}/move`, body);
    expect(elsewhere.status).toBe(404);
    const member = await addMemberThroughInvitation(h, owner, "sam@example.com", {
      role: "member",
    });
    expect((await member.get(`/projects/${s.projectId}/move-targets`)).status).toBe(404);
    const seeing = await addMember(h, owner, "kim@example.com", {
      scope: { projectIds: [s.projectId] },
    });
    const refused = await seeing.get(`/projects/${s.projectId}/move-targets`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(
      "Only owners and admins can move this project to another workspace. Ask one of them.",
    );
    expect((await service(s.web)).moving_id).toBeNull();
  });

  test("the plan says what stands in the way", async () => {
    const s = await shop();
    const { environments } = await makeProject(owner, "Blog");
    await makeService(owner, environments.development as string, {
      kind: "application",
      name: "blog",
      serverId: s.from.id,
    });
    const read = await plan(s);
    expect(read.servers[0]).toMatchObject({
      way: "copy",
      bringRefusal: "Other projects run on it too, so it stays.",
      to: { id: s.to.id },
    });
    s.to.freeBytes = 10;
    expect((await plan(s)).blockers.join(" ")).toContain("new-1 has 10 B free");
    s.to.freeBytes = 1_000_000_000;
    s.to.runner.disconnect();
    expect((await plan(s)).canMove).toBe(false);
  });
});
