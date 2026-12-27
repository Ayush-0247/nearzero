import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { keyContext } from "../src/domains/certificates.ts";
import { installFakeCompose } from "./support/fake-compose.ts";
import { personIdOf } from "./support/harness.ts";
import {
  act,
  copy,
  ended,
  eventually,
  h,
  machineFor,
  over,
  owner,
  plan,
  type Shop,
  service,
  shop,
  start,
  useMoves,
} from "./support/project-moves.ts";
import { addMember, makeService } from "./support/projects.ts";

/**
 * What changes hands when a project moves to another workspace (spec 55.4): its domains, backup
 * schedules, certificates, ports, tasks, webhooks, Compose stacks, and who sees it.
 */

setDefaultTimeout(60_000);
useMoves();

async function destination(workspaceId: string, name: string): Promise<string> {
  const row = await h.test.db
    .insertInto("backup_destination")
    .values({
      workspace_id: workspaceId,
      name,
      provider: "minio",
      endpoint: `https://${name.toLowerCase()}.example.com`,
      bucket: name.toLowerCase(),
      region: "us-east-1",
      keys_sealed: "nzs1.x",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function schedule(s: Shop, destinationId: string, folder = "shop/db"): Promise<string> {
  const row = await h.test.db
    .insertInto("backup_schedule")
    .values({
      workspace_id: s.home,
      service_id: s.db,
      destination_id: destinationId,
      kind: "database",
      database_name: "app",
      folder,
      cron: "0 3 * * *",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function backupRun(s: Shop, scheduleId: string): Promise<string> {
  const row = await h.test.db
    .insertInto("backup_run")
    .values({
      workspace_id: s.home,
      service_id: s.db,
      schedule_id: scheduleId,
      operation: "backup",
      kind: "database",
      service_kind: "postgres",
      service_name: "db",
      app_name: "db",
      project_name: "Shop",
      environment_name: "development",
      destination_name: "Home",
      status: "succeeded",
      trigger: "schedule",
    } as never)
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function hostname(
  s: Shop,
  values: { host: string; source: "own" | "zone" | "server"; zone?: string; automatic?: boolean },
): Promise<string> {
  const row = await h.test.db
    .insertInto("hostname")
    .values({
      workspace_id: s.home,
      host: values.host,
      source: values.source,
      zone_id: values.zone ?? null,
      automatic: values.automatic ?? false,
      service_id: s.web,
      port: 3000,
      target: s.from.id,
      route_key: null,
    } as never)
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

const hostnames = (serviceId: string) =>
  h.test.db
    .selectFrom("hostname")
    .select(["host", "source", "zone_id", "target", "workspace_id", "automatic"])
    .where("service_id", "=", serviceId)
    .orderBy("host")
    .execute();

describe("what goes along with a project (spec 55.4)", () => {
  test("its domains follow it, and a zone's record stays with the old workspace", async () => {
    const s = await shop();
    const zone = await h.test.db
      .insertInto("dns_zone")
      .values({
        workspace_id: s.home,
        name: "home.example.org",
        admin_email: "hostmaster@home.example.org",
        nameservers: ["ns1.home.example.org", "ns2.home.example.org"],
        health: JSON.stringify({}) as never,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await hostname(s, { host: "shop.example.com", source: "own" });
    const zoned = await hostname(s, {
      host: "shop.home.example.org",
      source: "zone",
      zone: zone.id,
    });
    await h.test.db
      .insertInto("dns_record")
      .values({
        zone_id: zone.id,
        name: "shop",
        type: "A",
        value: "192.0.2.1",
        managed: true,
        hostname_id: zoned,
      } as never)
      .execute();
    const read = await plan(s, copy(s));
    expect(read.dns.map((item: { host: string }) => item.host)).toEqual(["shop.example.com"]);
    expect(read.changes.join(" ")).toContain("shop.home.example.org stays a record in");

    const move = await over(await start(s, copy(s)));
    expect(move.error).toBeNull();
    const rows = (await hostnames(s.web)).filter((row) => !row.automatic);
    expect(rows).toEqual([
      expect.objectContaining({ host: "shop.example.com", source: "own", target: s.to.id }),
      expect.objectContaining({
        host: "shop.home.example.org",
        source: "own",
        zone_id: null,
        target: s.to.id,
        workspace_id: s.studio,
      }),
    ]);
    // Both answer on the new server, and nothing of them is left on the old one.
    expect(JSON.stringify([...s.to.runner.routes.values()])).toContain("shop.example.com");
    expect(JSON.stringify([...s.from.runner.routes.values()])).not.toContain("shop.example.com");
    const record = await h.test.db
      .selectFrom("dns_record")
      .select(["managed", "hostname_id", "value", "zone_id"])
      .executeTakeFirstOrThrow();
    expect(record).toMatchObject({ managed: false, hostname_id: null, zone_id: zone.id });
    expect(record.value).not.toBe("192.0.2.1");
    expect(move.notes.join(" ")).toContain(`Point shop.example.com at ${record.value}.`);
  });

  test("a schedule goes on with the chosen destination, and backups made stay", async () => {
    const s = await shop();
    const old = await schedule(s, await destination(s.home, "Home"));
    const twin = await schedule(s, await destination(s.home, "Second"));
    const run = await backupRun(s, old);
    const there = await destination(s.studio, "Studio");
    const read = await plan(s, copy(s));
    expect(read).toMatchObject({ schedules: 2, destinationId: there });
    const move = await over(await start(s, { ...copy(s), destinationId: there }));
    expect(move.error).toBeNull();
    const schedules = await h.test.db
      .selectFrom("backup_schedule")
      .select(["id", "workspace_id", "destination_id", "runs_for", "next_run_at"])
      .execute();
    expect(schedules).toEqual([
      {
        id: old,
        workspace_id: s.studio,
        destination_id: there,
        runs_for: await personIdOf(h, "owner@example.com"),
        next_run_at: expect.any(Date),
      },
    ]);
    expect(schedules.some((row) => row.id === twin)).toBe(false);
    expect(move.notes.join(" ")).toContain("two backup schedules that differed only in their");
    expect(
      await h.test.db
        .selectFrom("backup_run")
        .select(["workspace_id", "service_id", "schedule_id"])
        .where("id", "=", run)
        .executeTakeFirstOrThrow(),
    ).toEqual({ workspace_id: s.home, service_id: null, schedule_id: null });
  });

  test("without a destination the schedules are removed", async () => {
    const s = await shop();
    await schedule(s, await destination(s.home, "Home"));
    const read = await plan(s, { ...copy(s), destinationId: null });
    expect(read.changes.join(" ")).toContain("1 backup schedule is removed");
    expect((await over(await start(s, { ...copy(s), destinationId: null }))).state).toBe("done");
    expect(await h.test.db.selectFrom("backup_schedule").select("id").execute()).toEqual([]);
  });

  test("a certificate for its domain is on the new server too", async () => {
    const s = await shop();
    await hostname(s, { host: "shop.example.com", source: "own" });
    const row = await h.test.db
      .insertInto("uploaded_certificate")
      .values({
        workspace_id: s.home,
        name: "Shop",
        target: s.from.id,
        certificate_pem: "-----BEGIN CERTIFICATE-----",
        key_sealed: "nzs1.x",
        names: ["*.example.com"],
        not_before: new Date(0),
        not_after: new Date(Date.now() + 1e9),
        issuer: "Test",
        fingerprint: "ab:cd",
      } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    await h.test.db
      .updateTable("uploaded_certificate")
      .set({ key_sealed: h.services.secrets.seal("the key", keyContext(row.id)) })
      .execute();
    expect((await over(await start(s, copy(s)))).state).toBe("done");
    const all = await h.test.db
      .selectFrom("uploaded_certificate")
      .select(["id", "workspace_id", "target", "key_sealed"])
      .orderBy("created_at")
      .execute();
    expect(all.map((item) => [item.workspace_id, item.target])).toEqual([
      [s.home, s.from.id],
      [s.studio, s.to.id],
    ]);
    const made = all[1] as (typeof all)[number];
    expect(h.services.secrets.open(made.key_sealed, keyContext(made.id))).toEqual({
      ok: true,
      value: "the key",
    });
  });

  test("a database's public port stays, or changes when it is taken there", async () => {
    const s = await shop();
    await h.test.db
      .updateTable("service")
      .set({ public_port: 15432 })
      .where("id", "=", s.db)
      .execute();
    await act(s.studio);
    const made = await owner.post("/projects", { name: "Other" });
    const other = (
      await makeService(owner, made.body.environmentId, {
        kind: "postgres",
        name: "theirs",
        serverId: s.to.id,
      })
    ).service.id as string;
    await h.test.db
      .updateTable("service")
      .set({ public_port: 15432 })
      .where("id", "=", other)
      .execute();
    await act(s.home);
    expect((await plan(s, copy(s))).changes.join(" ")).toContain("Port 15432 is taken on new-1");
    const move = await over(await start(s, copy(s)));
    expect(move.state).toBe("done");
    const port = (await service(s.db)).public_port;
    expect(port).not.toBeNull();
    expect(port).not.toBe(15432);
    expect(move.notes.join(" ")).toContain(`db is reachable on port ${port} now`);
  });

  test("a stopped service is copied and stays stopped", async () => {
    const s = await shop();
    expect((await owner.post(`/services/${s.web}/stop`, {})).status).toBe(200);
    const read = await plan(s, copy(s));
    expect(read.changes.join(" ")).toContain("web isn't running, so it is copied but not started");
    const move = await over(await start(s, copy(s)));
    expect(move.state).toBe("done");
    expect(s.to.runner.serviceContainers(s.web)).toEqual([]);
    expect(s.to.data.size).toBe(2);
    expect(await service(s.web)).toMatchObject({ workspace_id: s.studio, server_id: s.to.id });
    await act(s.studio);
    const again = await owner.post(`/services/${s.web}/deployments`, {});
    expect(again.status).toBe(202);
    expect(await ended(again.body.deployment.id)).toBe("active");
  });

  test("its webhook, its tasks and its place in the old workspace's lists", async () => {
    const s = await shop();
    const member = await addMember(h, owner, "maya@example.com", {
      scope: { projectIds: [s.projectId], serviceIds: [s.web] },
    });
    expect((await member.get("/projects")).body.total).toBe(1);
    await h.test.db
      .insertInto("task")
      .values({
        workspace_id: s.home,
        name: "tidy",
        place: "container",
        service_id: s.web,
        cron: "0 4 * * *",
        script: "true",
      } as never)
      .execute();
    const status = await owner.put("/status-page/services", {
      services: [{ serviceId: s.web, label: null }],
    });
    expect(status.status).toBe(200);
    const token = "a".repeat(43);
    await h.test.db
      .insertInto("deploy_webhook")
      .values({
        service_id: s.web,
        workspace_id: s.home,
        secret_hash: "hash",
        token_sealed: h.services.secrets.seal(token, `deploy-webhook:${s.web}`),
      } as never)
      .execute();
    expect((await over(await start(s, copy(s)))).state).toBe("done");
    expect((await member.get("/projects")).body.total).toBe(0);
    expect(await h.test.db.selectFrom("access_scope_item").select("object_id").execute()).toEqual(
      [],
    );
    expect(
      await h.test.db.selectFrom("task").select(["workspace_id", "service_id"]).execute(),
    ).toEqual([{ workspace_id: s.studio, service_id: s.web }]);
    expect(await h.test.db.selectFrom("status_page_service").selectAll().execute()).toEqual([]);
    expect(
      await h.test.db.selectFrom("deploy_webhook").select(["workspace_id", "service_id"]).execute(),
    ).toEqual([{ workspace_id: s.studio, service_id: s.web }]);
  });

  test("a Compose stack moves with its folder and its volumes", async () => {
    const s = await shop();
    installFakeCompose(s.from.runner);
    installFakeCompose(s.to.runner);
    const stack = (
      await makeService(owner, s.environmentId, {
        kind: "compose",
        name: "stack",
        serverId: s.from.id,
        settings: {
          format: "compose",
          composeFile:
            'services:\n  cache:\n    image: redis:7\n    volumes: ["cache:/data"]\nvolumes:\n  cache: {}\n',
        },
      })
    ).service as { id: string; appName: string };
    await owner.patch(`/services/${stack.id}/deploy-settings`, { stabilitySeconds: 0 });
    const deploy = await owner.post(`/services/${stack.id}/deployments`, {});
    expect(deploy.status).toBe(202);
    await ended(deploy.body.deployment.id);
    const appName = (await service(stack.id)).app_name;
    s.from.data.set(appName, { text: "the stack's own files", moveId: null });
    s.from.runner.volumes.set(`${appName}_cache`, {
      "com.docker.compose.project": appName,
      "com.docker.compose.volume": "cache",
    });
    s.from.data.set(`${appName}_cache`, { text: "cached", moveId: null });
    const read = await plan(s, copy(s));
    expect(read.blockers).toEqual([]);
    const move = await over(await start(s, { ...copy(s), deleteOld: true }));
    expect(move.error).toBeNull();
    expect(move.items.map((item: { state: string }) => item.state)).toEqual([
      "done",
      "done",
      "done",
    ]);
    expect(s.to.data.get(appName)?.text).toBe("the stack's own files");
    expect(s.to.data.get(`${appName}_cache`)?.text).toBe("cached");
    expect(s.to.runner.volumes.get(`${appName}_cache`)).toMatchObject({
      "com.docker.compose.volume": "cache",
    });
    expect(s.to.running(stack.id)).toBe(1);
    expect(s.from.runner.serviceContainers(stack.id)).toEqual([]);
  });

  test("a project without services changes hands at once", async () => {
    const s = await shop();
    const made = await owner.post("/projects", { name: "Empty" });
    const id = made.body.project.id as string;
    const read = await owner.post(`/projects/${id}/move-plan`, { workspaceId: s.studio });
    expect(read.body.plan).toMatchObject({
      canMove: true,
      servers: [],
      items: [],
      downtime: false,
    });
    const reply = await owner.post(`/projects/${id}/move`, {
      workspaceId: s.studio,
      fingerprint: read.body.plan.fingerprint,
      confirm: "Empty",
    });
    expect(reply.status).toBe(202);
    expect((await over(reply.body.move.id)).state).toBe("done");
    await act(s.studio);
    expect((await owner.get(`/projects/${id}`)).status).toBe(200);
  });

  test("of two servers, one can come along while the other's apps are copied", async () => {
    const s = await shop();
    const second = await machineFor(owner, "old-2");
    const cache = (
      await makeService(owner, s.environmentId, {
        kind: "redis",
        name: "cache",
        serverId: second.id,
      })
    ).service.id as string;
    const first = await owner.post(`/services/${cache}/deployments`, {});
    await ended(first.body.deployment.id);
    const choices = {
      servers: {
        [s.from.id]: { way: "copy", serverId: s.to.id },
        [second.id]: { way: "bring" },
      },
    };
    const move = await over(await start(s, choices));
    expect(move.state).toBe("done");
    expect(await service(cache)).toMatchObject({
      workspace_id: s.studio,
      server_id: second.id,
      status: "running",
    });
    expect(second.running(cache)).toBe(1);
    expect((await service(s.web)).server_id).toBe(s.to.id);
    await eventually("the servers", async () => {
      const rows = await h.test.db
        .selectFrom("server")
        .select(["name", "workspace_id"])
        .orderBy("name")
        .execute();
      return rows.map((row) => row.workspace_id).join() === [s.studio, s.home, s.studio].join();
    });
  });
});
