import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "kysely";
import type { Db } from "../src/db/database.ts";
import { silentLogger } from "../src/log.ts";
import { carryOutMove } from "../src/project-moves/job.ts";
import { reviveMoves } from "../src/project-moves/runs.ts";
import { moveTimes } from "../src/project-moves/store.ts";
import type { ControlServices } from "../src/services.ts";
import {
  act,
  copy,
  ended,
  eventually,
  gateOn,
  h,
  type Machine,
  machineFor,
  over,
  owner,
  plan,
  push,
  type Shop,
  service,
  shop,
  start,
  useMoves,
  viewOf,
  worker,
} from "./support/project-moves.ts";
import { makeService } from "./support/projects.ts";

/**
 * That a move to another workspace never loses data (spec 55.3, 55.5): what runs is stopped
 * whatever Nearzero last noted about it, what ran meanwhile is copied again, nothing is put back
 * once the project has changed workspace, and what can't be put back keeps nothing else down.
 */

setDefaultTimeout(60_000);
useMoves();

const COMMIT = "feedfacefeedfacefeedfacefeedfacefeedface";

/** The one container a service has on a pretend server. */
const containerOf = (machine: Machine, serviceId: string) => {
  const [container] = machine.runner.serviceContainers(serviceId);
  if (!container) throw new Error("It has no container there.");
  return container;
};

/** The name of the volume a service's container mounts there. */
const volumeOf = (machine: Machine, serviceId: string) =>
  containerOf(machine, serviceId).mounts?.find((mount) => machine.data.has(mount.source))
    ?.source as string;

const copying = (id: string) =>
  eventually("the copy", async () => (await viewOf(id)).phase === "copying");

/** The move's job may be taken again, as after a restart of Nearzero. */
const jobAgain = () =>
  sql`update job set state = 'queued', run_at = now(), locked_by = null, locked_until = null where kind = 'project.move'`.execute(
    h.test.db,
  );

/** Services whose database runs `after` once each transaction was saved. */
function savedThen(after: () => Promise<void>): ControlServices {
  const db = new Proxy(h.test.db, {
    get(target, key) {
      if (key === "transaction") {
        return () => ({
          execute: async (work: (trx: Db) => Promise<unknown>) => {
            const result = await target.transaction().execute(work as never);
            await after();
            return result;
          },
        });
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return Object.create(h.services, { db: { value: db } });
}

const switched = async (id: string) =>
  (
    await h.test.db
      .selectFrom("project_move")
      .select("switched_at")
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).switched_at !== null;

const auditOf = (projectId: string) =>
  h.test.db
    .selectFrom("audit_event")
    .select(["workspace_id", "action"])
    .where("target_id", "=", projectId)
    .where("action", "in", ["project.moved-out", "project.moved-in"])
    .orderBy("action")
    .execute();

/** A redis on a second old server, with the volume it is given. */
async function secondServer(s: Shop, volume: string) {
  const machine = await machineFor(owner, "old-2");
  const id = (
    await makeService(owner, s.environmentId, {
      kind: "redis",
      name: "cache",
      serverId: machine.id,
      settings: { dataVolume: volume },
    })
  ).service.id as string;
  await h.test.db
    .updateTable("service")
    .set({ settings: sql`settings || ${JSON.stringify({ dataVolume: volume })}::jsonb` })
    .where("id", "=", id)
    .execute();
  await ended((await owner.post(`/services/${id}/deployments`, {})).body.deployment.id);
  machine.data.set(volume, { text: "what the cache holds", moveId: null });
  return { machine, id };
}

describe("a move keeps every byte (spec 55.3)", () => {
  test("two old servers' volumes of one name never go to the same server", async () => {
    const s = await shop();
    const name = volumeOf(s.from, s.db);
    const second = await secondServer(s, name);
    const choices = {
      servers: {
        [s.from.id]: { way: "copy", serverId: s.to.id },
        [second.machine.id]: { way: "copy", serverId: s.to.id },
      },
    };
    const read = await plan(s, choices);
    expect(read.canMove).toBe(false);
    expect(read.blockers).toEqual([
      `cache and db each have a volume named ${name}, on different servers, so they can't go to the same one. Choose another server for one of them.`,
    ]);
    // Each on a server of its own, both arrive.
    await act(s.studio);
    const other = await machineFor(owner, "new-2");
    await act(s.home);
    choices.servers[second.machine.id] = { way: "copy", serverId: other.id };
    const move = await over(await start(s, { ...choices, deleteOld: true }));
    expect(move).toMatchObject({ state: "done", error: null });
    expect(s.to.data.get(name)?.text).toBe(`what ${name} holds`);
    expect(other.data.get(name)?.text).toBe("what the cache holds");
  });

  test("what runs is stopped first, even when it is marked as stopped", async () => {
    const s = await shop();
    // As after a start Nearzero never heard the end of, or one made on the server itself.
    await h.test.db
      .updateTable("service")
      .set({ status: "stopped" })
      .where("id", "in", [s.web, s.db])
      .execute();
    expect(s.from.running(s.web)).toBe(1);
    const read = await plan(s, copy(s));
    expect(read.downtime).toBe(true);
    expect(read.changes.join(" ")).not.toContain("isn't running");
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await copying(id);
    expect(s.from.running(s.web) + s.from.running(s.db)).toBe(0);
    open();
    const move = await over(id);
    expect(move).toMatchObject({ state: "done", error: null });
    expect([...s.from.torn]).toEqual([]);
    // It ran, so it runs there too.
    expect(s.to.running(s.web)).toBe(1);
    expect(s.to.running(s.db)).toBe(1);
  });

  test("what ran again meanwhile is stopped and copied again", async () => {
    const s = await shop();
    const name = volumeOf(s.from, s.db);
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await copying(id);
    // Its server restarts, and Docker starts the database by itself.
    s.from.runner.disconnect();
    await eventually("the wait", async () => (await viewOf(id)).waitingFor);
    containerOf(s.from, s.db).state = "running";
    s.from.data.set(name, { text: "an order from after the copy", moveId: null });
    await s.from.runner.reconnect();
    open();
    const move = await over(id);
    expect(move).toMatchObject({ state: "done", error: null });
    expect(s.to.data.get(name)?.text).toBe("an order from after the copy");
    expect([...s.from.torn]).toEqual([]);
  });

  test("a last look before the switch finds what ran without a word", async () => {
    const s = await shop();
    const name = volumeOf(s.from, s.web);
    const id = await start(s, copy(s));
    // Somebody starts it on the server itself, right after its data was copied.
    const stop = s.to.runner.extraHandlers.get("data.receive");
    let done = false;
    s.to.runner.extraHandlers.set("data.receive", async (params, write) => {
      const answer = await stop?.(params, write);
      if (!done && (params.place as { name?: string }).name === name) {
        done = true;
        containerOf(s.from, s.web).state = "running";
        s.from.data.set(name, { text: "a picture from after the copy", moveId: null });
      }
      return answer;
    });
    const move = await over(id);
    expect(done).toBe(true);
    expect(move).toMatchObject({ state: "done", error: null });
    expect(s.to.data.get(name)?.text).toBe("a picture from after the copy");
    expect(s.from.running(s.web)).toBe(0);
  });

  test("a service something keeps starting stops the move, not the data", async () => {
    const s = await shop();
    const web = containerOf(s.from, s.web).id;
    s.from.runner.extraHandlers.set("container.stop", async (params) => {
      const container = s.from.runner.containers.get(String(params.id));
      if (!container) throw new Error("It isn't there.");
      // Whatever watches it has it up again before anybody can look.
      container.state = container.id === web ? "running" : "exited";
      return {};
    });
    const move = await over(await start(s, copy(s)));
    expect(move.state).toBe("failed");
    expect(move.error).toContain(
      "web started again on the old server each time the move had stopped it.",
    );
    expect(await service(s.web)).toMatchObject({ workspace_id: s.home, moving_id: null });
    expect(s.from.running(s.db)).toBe(1);
    expect(s.to.data.size).toBe(0);
  });
});

describe("the switch is all or nothing (spec 55.5)", () => {
  test("an answer lost right after it was saved undoes nothing", async () => {
    const s = await shop();
    await worker.stop({ graceMs: 1_000 });
    const id = await start(s, copy(s));
    let lost = false;
    const services = savedThen(async () => {
      if (lost || !(await switched(id))) return;
      lost = true;
      throw new Error("Connection terminated unexpectedly");
    });
    const running = carryOutMove(services, id, new AbortController().signal, silentLogger);
    // The deploys of the new copy need the worker.
    await eventually("the switch", () => switched(id));
    worker.start();
    await running;
    expect(lost).toBe(true);
    expect(await viewOf(id)).toMatchObject({ state: "done", error: null });
    expect(await service(s.web)).toMatchObject({ workspace_id: s.studio, server_id: s.to.id });
    expect(s.to.data.size).toBe(2);
    expect(s.to.running(s.web)).toBe(1);
    expect(s.to.running(s.db)).toBe(1);
  });

  test("a restart right after it forgets no note, no log entry and no DNS zone", async () => {
    const s = await shop();
    const zone = await h.test.db
      .insertInto("dns_zone")
      .values({
        workspace_id: s.home,
        name: "shop.example.com",
        admin_email: "hostmaster@shop.example.com",
        nameservers: ["ns1.shop.example.com", "ns2.shop.example.com"],
        health: JSON.stringify({}) as never,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const [host, zoneId] of [
      ["shop.example.com", zone.id],
      ["www.example.org", null],
    ] as const) {
      await h.test.db
        .insertInto("hostname")
        .values({
          workspace_id: s.home,
          host,
          source: zoneId ? "zone" : "own",
          zone_id: zoneId,
          service_id: s.web,
          port: 3000,
          target: s.from.id,
        } as never)
        .execute();
    }
    await worker.stop({ graceMs: 1_000 });
    const id = await start(s, copy(s));
    const nearzero = new AbortController();
    const services = savedThen(async () => {
      if (!(await switched(id))) return;
      nearzero.abort();
      throw new Error("Nearzero is stopping.");
    });
    await expect(carryOutMove(services, id, nearzero.signal, silentLogger)).rejects.toThrow();
    const kept = await h.test.db
      .selectFrom("project_move")
      .select(["zones", "notes"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(kept.zones).toEqual([zone.id]);
    expect(kept.notes.join(" ")).toContain("Point www.example.org at");
    await jobAgain();
    worker.start();
    const move = await over(id);
    expect(move).toMatchObject({ state: "done", error: null });
    expect(move.notes.join(" ")).toContain("Point www.example.org at");
    expect(await auditOf(s.projectId)).toEqual([
      { workspace_id: s.studio, action: "project.moved-in" },
      { workspace_id: s.home, action: "project.moved-out" },
    ]);
    const after = await h.test.db
      .selectFrom("project_move")
      .select("zones")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(after.zones).toEqual([]);
  });
});

describe("putting a move back (spec 55.5)", () => {
  test("one container that can't start keeps nothing else down", async () => {
    const s = await shop();
    const db = containerOf(s.from, s.db).id;
    s.from.runner.extraHandlers.set("container.start", async (params) => {
      const container = s.from.runner.containers.get(String(params.id));
      if (!container || container.id === db) throw new Error("port is already allocated");
      container.state = "running";
      return {};
    });
    const open = gateOn(s.to);
    s.to.refuses.push("This server's disk is full.");
    const id = await start(s, copy(s));
    await copying(id);
    open();
    const move = await over(id);
    expect(move.state).toBe("failed");
    expect(move.error).toContain("This server's disk is full.");
    expect(s.from.running(s.web)).toBe(1);
    expect(move.notes).toEqual(["db couldn't be started again: port is already allocated"]);
    expect(s.to.data.size).toBe(0);
    expect((await service(s.web)).moving_id).toBeNull();
  });

  test("a new server that stays away doesn't keep the old one's apps down", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await copying(id);
    s.to.runner.disconnect();
    open();
    expect((await owner.post(`/project-moves/${id}/cancel`, {})).status).toBe(200);
    await eventually("the apps", async () => s.from.running(s.web) + s.from.running(s.db) === 2);
    expect((await viewOf(id)).state).toBe("running");
    await s.to.runner.reconnect();
    expect((await over(id)).state).toBe("cancelled");
    expect(s.to.data.size).toBe(0);
  });

  test("a push that was held outlives a restart in the middle of it", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await copying(id);
    await push(s.web, COMMIT);
    await worker.stop({ graceMs: 1_000 });
    await h.test.db
      .updateTable("project_move")
      .set({ cancel_requested_at: new Date() })
      .where("id", "=", id)
      .execute();
    open();
    // It stops the moment the project was let go of, before the push has its deploy.
    const nearzero = new AbortController();
    const services = savedThen(async () => {
      if ((await service(s.web)).moving_id !== null) return;
      nearzero.abort();
      throw new Error("Nearzero is stopping.");
    });
    await expect(carryOutMove(services, id, nearzero.signal, silentLogger)).rejects.toThrow();
    await jobAgain();
    worker.start();
    expect((await over(id)).state).toBe("cancelled");
    await eventually("the push's deploy", async () => {
      const rows = await h.test.db
        .selectFrom("deployment")
        .select("status")
        .where("service_id", "=", s.web)
        .where("commit_hash", "=", COMMIT)
        .execute();
      return rows.length === 1 && rows[0]?.status === "active";
    });
  });

  test("a move that gave up twice still deploys what was pushed", async () => {
    const s = await shop();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await copying(id);
    await push(s.web, COMMIT);
    await worker.stop({ graceMs: 10 });
    open();
    const giveUp = () =>
      sql`update job set state = 'failed', locked_by = null, locked_until = null where kind = 'project.move'`.execute(
        h.test.db,
      );
    await giveUp();
    await reviveMoves(h.test.db, silentLogger);
    await giveUp();
    await reviveMoves(h.test.db, silentLogger);
    worker.start();
    expect((await viewOf(id)).state).toBe("failed");
    await eventually("the push's deploy", async () => {
      const row = await h.test.db
        .selectFrom("deployment")
        .select("status")
        .where("service_id", "=", s.web)
        .where("commit_hash", "=", COMMIT)
        .executeTakeFirst();
      return row?.status === "active";
    });
  });
});

describe("what a move waits for, and what ends it (spec 55.5)", () => {
  test("a server that is away when it begins is waited for", async () => {
    const s = await shop();
    await worker.stop({ graceMs: 1_000 });
    const id = await start(s, copy(s));
    s.to.runner.disconnect();
    worker.start();
    const waiting = await eventually("the wait", async () => (await viewOf(id)).waitingFor);
    expect(waiting).toBe("new-1 isn't connected.");
    expect(s.from.running(s.web)).toBe(1);
    await s.to.runner.reconnect();
    expect(await over(id)).toMatchObject({ state: "done", waitingFor: null });
  });

  test("one that stays away ends it, with everything still running", async () => {
    const s = await shop();
    await worker.stop({ graceMs: 1_000 });
    const id = await start(s, copy(s));
    s.from.runner.disconnect();
    moveTimes.waitMs = 50;
    worker.start();
    const move = await over(id);
    expect(move).toMatchObject({ state: "failed", notes: [] });
    expect(move.error).toBe("A server wasn't reachable for half an hour: old-1 isn't connected.");
    expect(s.from.running(s.web)).toBe(1);
  });

  test("a connected server whose Docker doesn't answer ends it as well", async () => {
    const s = await shop();
    s.to.dockerDown = true;
    moveTimes.waitMs = 1_500;
    const id = await start(s, copy(s));
    // It says so all the while, though the old server answers everything it is asked.
    const said = new Set<string | null>();
    const move = await eventually("the move to end", async () => {
      const now = await viewOf(id);
      if (now.phase === "copying" && (said.size > 0 || now.waitingFor)) said.add(now.waitingFor);
      return now.state === "running" ? null : now;
    });
    expect([...said]).toHaveLength(1);
    expect([...said][0]).toStartWith("On new-1: Docker isn't reachable");
    expect(move.state).toBe("failed");
    expect(move.error).toContain("for half an hour");
    expect(s.from.running(s.web)).toBe(1);
    expect(s.from.running(s.db)).toBe(1);
  });

  test("and once its Docker answers again, the move goes on", async () => {
    const s = await shop();
    s.to.dockerDown = true;
    const id = await start(s, copy(s));
    await eventually("the wait", async () => (await viewOf(id)).waitingFor);
    s.to.dockerDown = false;
    expect(await over(id)).toMatchObject({ state: "done", error: null, waitingFor: null });
    expect([...s.from.torn]).toEqual([]);
    expect(s.to.running(s.web)).toBe(1);
  });

  test("what changed in the new workspace meanwhile is said in words", async () => {
    const s = await shop();
    const second = await secondServer(s, "cache-data");
    const open = gateOn(s.to);
    const id = await start(s, {
      servers: {
        [s.from.id]: { way: "copy", serverId: s.to.id },
        [second.machine.id]: { way: "bring" },
      },
    });
    await copying(id);
    await act(s.studio);
    await machineFor(owner, "OLD-2");
    await act(s.home);
    open();
    const move = await over(id);
    expect(move.state).toBe("failed");
    expect(move.error).toBe(
      "Studio has a server named old-2 by now. Rename one of them, then start the move again.",
    );
    expect(s.from.running(s.web)).toBe(1);
    expect(second.machine.running(second.id)).toBe(1);
  });

  test("a chosen backup destination that is gone is said too", async () => {
    const s = await shop();
    const made = async (workspaceId: string, name: string) =>
      (
        await h.test.db
          .insertInto("backup_destination")
          .values({
            workspace_id: workspaceId,
            name,
            provider: "minio",
            endpoint: "https://backups.example.com",
            bucket: name.toLowerCase(),
            region: "us-east-1",
            keys_sealed: "nzs1.x",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    await h.test.db
      .insertInto("backup_schedule")
      .values({
        workspace_id: s.home,
        service_id: s.db,
        destination_id: await made(s.home, "Home"),
        kind: "database",
        database_name: "app",
        folder: "shop/db",
        cron: "0 3 * * *",
      })
      .execute();
    const destinationId = await made(s.studio, "Theirs");
    const open = gateOn(s.to);
    const id = await start(s, { ...copy(s), destinationId });
    await copying(id);
    await h.test.db.deleteFrom("backup_destination").where("id", "=", destinationId).execute();
    open();
    const move = await over(id);
    expect(move.state).toBe("failed");
    expect(move.error).toBe(
      "The backup destination chosen for the schedules isn't in Studio any more. Start the move again and choose another.",
    );
  });

  test("a fault of Nearzero's own shows no database words", async () => {
    const s = await shop();
    await worker.stop({ graceMs: 1_000 });
    const id = await start(s, copy(s));
    let thrown = false;
    const services = savedThen(async () => {
      if (thrown) return;
      thrown = true;
      throw new Error('duplicate key value violates unique constraint "some_idx"');
    });
    await carryOutMove(services, id, new AbortController().signal, silentLogger);
    expect(await viewOf(id)).toMatchObject({
      state: "failed",
      error: "Nearzero itself ran into a problem. Its log says more.",
    });
    expect(s.from.running(s.web)).toBe(1);
  });
});
