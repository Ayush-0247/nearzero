import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { MOVING_REFUSAL } from "@nearzero/shared";
import { sql } from "kysely";
import {
  assignAutomatic,
  HOSTNAME_COLUMNS,
  type HostnameRow,
  loadServices,
  removeRow,
} from "../src/domains/hostnames.ts";
import { installFakeCompose } from "./support/fake-compose.ts";
import {
  act,
  copy,
  eventually,
  gateOn,
  h,
  type Machine,
  machineFor,
  over,
  owner,
  plan,
  type Shop,
  service,
  shop,
  start,
  useMoves,
  viewOf,
} from "./support/project-moves.ts";
import { makeProject, makeService } from "./support/projects.ts";

/**
 * What a project's domains, tasks, ports, schedules and servers do around a move to another
 * workspace (spec 55.2 to 55.5): what is refused while it is held, what the plan names, and the
 * rows that go along with a server.
 */

setDefaultTimeout(60_000);
useMoves();

async function hostname(s: Shop, host: string, values: Record<string, unknown> = {}) {
  const row = await h.test.db
    .insertInto("hostname")
    .values({
      workspace_id: s.home,
      host,
      source: "own",
      service_id: s.web,
      port: 3000,
      target: s.from.id,
      ...values,
    } as never)
    .returning(HOSTNAME_COLUMNS)
    .executeTakeFirstOrThrow();
  return row as HostnameRow;
}

const copying = (id: string) =>
  eventually("the copy", async () => (await viewOf(id)).phase === "copying");

/** An app on a second old server. */
async function secondApp(s: Shop, name: string): Promise<{ machine: Machine; id: string }> {
  const machine = await machineFor(owner, "old-2");
  const id = (
    await makeService(owner, s.environmentId, {
      kind: "application",
      name,
      serverId: machine.id,
      settings: { servicePort: 3000 },
    })
  ).service.id as string;
  return { machine, id };
}

const publish = async (serviceId: string, port: number) => {
  const reply = await owner.put(`/services/${serviceId}/ports`, {
    ports: [{ containerPort: 3000, publishedPort: port, protocol: "tcp", mode: "host" }],
  });
  expect(reply.status).toBe(200);
};

describe("while a project is held (spec 55.5)", () => {
  test("its hostnames, their defaults and its tasks stay as they are", async () => {
    const s = await shop();
    const taken = await hostname(s, "shop.example.com");
    const spare = await hostname(s, "spare.example.com", { service_id: null, port: null });
    const { id: taskId } = await h.test.db
      .insertInto("task")
      .values({
        workspace_id: s.home,
        name: "tidy",
        place: "container",
        service_id: s.web,
        cron: "0 4 * * *",
        script: "true",
      } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await copying(id);
    const { id: runId } = await h.test.db
      .insertInto("task_run")
      .values({ task_id: taskId, trigger: "manual" } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    const refused = [
      await owner.post("/domains/hostnames", {
        hostname: "new.example.com",
        connect: { serviceId: s.web },
      }),
      await owner.post(`/domains/hostnames/${spare.id}/connect`, { serviceId: s.web }),
      await owner.post(`/domains/hostnames/${taken.id}/disconnect`, {}),
      await owner.delete(`/domains/hostnames/${taken.id}`),
      await owner.post(`/services/${s.web}/hostnames/generate`, {}),
      await owner.put(`/domains/defaults/${s.environmentId}`, { source: "none", prefix: "" }),
      await owner.delete(`/tasks/${taskId}`),
      await owner.post(`/task-runs/${runId}/stop`, {}),
    ];
    expect(refused.map((reply) => [reply.status, reply.body.error?.message])).toEqual(
      refused.map(() => [409, MOVING_REFUSAL]),
    );
    // Reading goes on.
    const read = [
      await owner.get(`/domains/hostnames/${taken.id}`),
      await owner.get(`/services/${s.web}/hostnames`),
      await owner.get(`/tasks/${taskId}`),
      await owner.get(`/task-runs/${runId}`),
    ];
    expect(read.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
    open();
    expect((await over(id)).state).toBe("done");
    await act(s.studio);
    expect((await owner.delete(`/tasks/${taskId}`)).status).toBeLessThan(300);
  });

  test("a change that had begun before the move did is refused as it saves", async () => {
    const s = await shop();
    const row = await hostname(s, "shop.example.com");
    const before = (await loadServices(h.test.db, s.home, [s.web])).get(s.web);
    if (!before) throw new Error("It isn't there.");
    const open = gateOn(s.to);
    const id = await start(s, copy(s));
    await copying(id);
    await expect(removeRow(h.services, row, before)).rejects.toThrow(MOVING_REFUSAL);
    await expect(
      assignAutomatic(
        h.services,
        before,
        { kind: "platform", parent: "apps.example.com" },
        { writeRoute: false, createdBy: null },
      ),
    ).rejects.toThrow(MOVING_REFUSAL);
    open();
    expect((await over(id)).state).toBe("done");
    // After it the service is somewhere else, so what was looked at no longer holds.
    await expect(removeRow(h.services, row, before)).rejects.toThrow(MOVING_REFUSAL);
    expect(
      await h.test.db
        .selectFrom("hostname")
        .select("host")
        .where("service_id", "=", s.web)
        .execute(),
    ).toEqual([{ host: "shop.example.com" }]);
  });
});

describe("what the plan finds (spec 55.2, 55.3)", () => {
  test("two arriving apps that publish one port can't share a server", async () => {
    const s = await shop();
    const second = await secondApp(s, "admin");
    await publish(s.web, 8080);
    await publish(second.id, 8080);
    const read = await plan(s, {
      servers: {
        [s.from.id]: { way: "copy", serverId: s.to.id },
        [second.machine.id]: { way: "copy", serverId: s.to.id },
      },
    });
    expect(read.blockers).toEqual([
      "admin and web both publish port 8080/TCP, so they can't go to the same server. Change the port of one of them, or choose another server for it.",
    ]);
  });

  test("a database gives way to an app that arrives with its public port", async () => {
    const s = await shop();
    const second = await secondApp(s, "admin");
    await publish(second.id, 15432);
    await h.test.db
      .updateTable("service")
      .set({ public_port: 15432 })
      .where("id", "=", s.db)
      .execute();
    const choices = {
      servers: {
        [s.from.id]: { way: "copy", serverId: s.to.id },
        [second.machine.id]: { way: "copy", serverId: s.to.id },
      },
    };
    const read = await plan(s, choices);
    expect(read.blockers).toEqual([]);
    expect(read.changes.join(" ")).toContain("Port 15432 is taken on new-1");
    const move = await over(await start(s, choices));
    expect(move.state).toBe("done");
    const { public_port: port } = await service(s.db);
    expect(port).not.toBeNull();
    expect(port).not.toBe(15432);
  });

  const FILE = `services:
  app:
    image: redis:7
    volumes:
      - ./own:/a
      - ../shared:/b
      - \${FILES}/pictures:/c
      - \${INSIDE:-./more}:/d
      - /etc/localtime:/etc/localtime:ro
      - /var/run/docker.sock:/var/run/docker.sock
      - data:/e
    networks: [office, edge, default]
  other:
    image: redis:7
networks:
  office:
    external: true
    name: office-net
  edge:
    external: true
    name: nearzero-edge
  unused:
    external: true
volumes:
  data: {}
`;
  const LEFT = [
    { what: "../shared", reason: expect.stringContaining("folder") },
    { what: "/srv/files/pictures", reason: expect.stringContaining("folder") },
    {
      what: "office-net",
      reason:
        "It is a Docker network made outside the stack. Make one with this name on the new server first.",
    },
  ];

  test("a pasted stack's folders and networks outside it are named", async () => {
    const s = await shop();
    installFakeCompose(s.from.runner);
    const { id } = (
      await makeService(owner, s.environmentId, {
        kind: "compose",
        name: "stack",
        serverId: s.from.id,
        settings: { format: "compose", composeFile: FILE },
      })
    ).service as { id: string };
    await owner.put(`/services/${id}/variables`, { text: "FILES=/srv/files\n" });
    const read = await plan(s, copy(s));
    expect(read.notCopied.filter((item: { service: string }) => item.service === "stack")).toEqual(
      LEFT.map((item) => ({ service: "stack", ...item })),
    );
  });

  test("a repository's stack too, from the file it was last deployed with", async () => {
    const s = await shop();
    installFakeCompose(s.from.runner);
    const { id } = (
      await makeService(owner, s.environmentId, {
        kind: "compose",
        name: "stack",
        serverId: s.from.id,
        settings: { format: "compose", composeFile: "services:\n  a:\n    image: redis:7\n" },
      })
    ).service as { id: string };
    const saved = await owner.put(`/services/${id}/source`, {
      type: "git",
      url: "https://git.example.test/acme/stack.git",
      branch: "main",
    });
    expect(saved.status).toBe(200);
    await owner.put(`/services/${id}/variables`, { text: "FILES=/srv/files\n" });
    await h.test.db
      .insertInto("compose_stack")
      .values({ service_id: id, compose_file: FILE, project_directory: "repo" })
      .execute();
    const read = await plan(s, copy(s));
    const mine = read.notCopied.filter((item: { service: string }) => item.service === "stack");
    // Its folder is the repository, so ../ is still inside the stack's own.
    expect(mine).toEqual(LEFT.slice(1).map((item) => ({ service: "stack", ...item })));
  });
});

describe("what goes along (spec 55.4)", () => {
  test("a schedule from before folders had names gets one", async () => {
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
        folder: "",
        legacy_files: true,
        cron: "0 3 * * *",
      } as never)
      .execute();
    const destinationId = await made(s.studio, "Theirs");
    const move = await over(await start(s, { ...copy(s), destinationId }));
    expect(move).toMatchObject({ state: "done", error: null });
    expect(
      await h.test.db
        .selectFrom("backup_schedule")
        .select(["workspace_id", "folder", "destination_id"])
        .execute(),
    ).toEqual([
      {
        workspace_id: s.studio,
        folder: (await service(s.db)).app_name,
        destination_id: destinationId,
      },
    ]);
  });

  test("a server that comes along brings its spare hostnames and its restarts", async () => {
    const s = await shop();
    await hostname(s, "spare.example.com", { service_id: null, port: null });
    await h.test.db
      .insertInto("server_restart")
      .values({ target: s.from.id, workspace_id: s.home, state: "succeeded" } as never)
      .execute();
    const move = await over(await start(s, { servers: { [s.from.id]: { way: "bring" } } }));
    expect(move).toMatchObject({ state: "done", error: null });
    expect(
      await h.test.db.selectFrom("hostname").select(["host", "workspace_id"]).execute(),
    ).toEqual([{ host: "spare.example.com", workspace_id: s.studio }]);
    expect(await h.test.db.selectFrom("server_restart").select("workspace_id").execute()).toEqual([
      { workspace_id: s.studio },
    ]);
  });

  test("a key an app of another project uses by then keeps its server", async () => {
    const s = await shop();
    const second = await secondApp(s, "admin");
    const { ssh_key_id: keyId } = await h.test.db
      .selectFrom("server")
      .select("ssh_key_id")
      .where("id", "=", second.machine.id)
      .executeTakeFirstOrThrow();
    const { environments } = await makeProject(owner, "Blog");
    const blog = (
      await makeService(owner, environments.development as string, {
        kind: "application",
        name: "blog",
        serverId: s.from.id,
      })
    ).service.id as string;
    const open = gateOn(s.to);
    const id = await start(s, {
      servers: {
        [s.from.id]: { way: "copy", serverId: s.to.id },
        [second.machine.id]: { way: "bring" },
      },
    });
    await copying(id);
    const source = { type: "git", url: "git@git.example.test:acme/blog.git", sshKeyId: keyId };
    await h.test.db
      .updateTable("service")
      .set({ settings: sql`settings || ${JSON.stringify({ source })}::jsonb` })
      .where("id", "=", blog)
      .execute();
    open();
    const move = await over(id);
    expect(move.state).toBe("failed");
    expect(move.error).toContain("blog");
    expect((await service(second.id)).workspace_id).toBe(s.home);
  });

  test("a closed preview's note is right even when the move then stops", async () => {
    const s = await shop();
    await h.test.db
      .insertInto("pull_request_preview")
      .values({
        workspace_id: s.home,
        app_id: s.web,
        number: 7,
        head_branch: "cart",
        base_branch: "main",
        head_commit: "0123456",
        state: "failed",
      } as never)
      .execute();
    expect((await over(await start(s, copy(s)))).state).toBe("done");
    expect(
      await h.test.db.selectFrom("pull_request_preview").select(["state", "note"]).execute(),
    ).toEqual([
      {
        state: "removed",
        note: "Closed because the app was being moved to another workspace. The next push brings this preview back.",
      },
    ]);
  });
});
