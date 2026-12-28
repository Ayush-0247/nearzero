import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { migrate } from "../src/db/migrate.ts";
import { createTestDatabase, MIGRATIONS_DIR, type TestDatabase } from "./support/database.ts";

/**
 * Migration 1026 (spec 66.8, 66.9): a Redis's schedules save its data instead of copying its
 * volume, and a backup whose file Keep N deleted is no longer offered for a restore.
 */

setDefaultTimeout(120_000);

let current: TestDatabase;
let folder = "";

beforeAll(async () => {
  current = await createTestDatabase();
  folder = await mkdtemp(join(tmpdir(), "nearzero-1026-"));
  for (const name of await readdir(MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && Number(name.slice(0, 4)) < 1026)
      await copyFile(join(MIGRATIONS_DIR, name), join(folder, name));
  }
  await migrate(current.db, { directory: folder });
});

afterAll(async () => {
  await current?.drop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

async function id(query: ReturnType<typeof sql<{ id: string }>>): Promise<string> {
  const { rows } = await query.execute(current.db);
  return (rows[0] as { id: string }).id;
}

describe("1026: backups people can restore", () => {
  test("Redis's own volume becomes a database backup; other volumes and files stay", async () => {
    const workspace = await id(
      sql`insert into workspace (name, slug) values ('Acme', 'acme') returning id`,
    );
    const project = await id(
      sql`insert into project (workspace_id, name) values (${workspace}, 'Shop') returning id`,
    );
    const environment = await id(sql`
      insert into environment (workspace_id, project_id, name)
      values (${workspace}, ${project}, 'production') returning id`);
    const destination = await id(sql`
      insert into backup_destination (workspace_id, name, provider, endpoint, bucket, keys_sealed)
      values (${workspace}, 'Offsite', 'cloudflare-r2', 'https://r2.example.com', 'acme', 'x') returning id`);
    const service = (kind: string, name: string, settings: object = {}) =>
      id(sql`
        insert into service (workspace_id, project_id, environment_id, kind, name, app_name_base,
          app_name, settings)
        values (${workspace}, ${project}, ${environment}, ${kind}, ${name}, ${name},
          ${`${name}-abc`}, ${JSON.stringify(settings)}::jsonb) returning id`);
    const schedule = (serviceId: string, volume: string, folderName = "daily") =>
      id(sql`
        insert into backup_schedule (workspace_id, service_id, destination_id, kind, volume_name,
          folder, cron, stop_service)
        values (${workspace}, ${serviceId}, ${destination}, 'volume', ${volume}, ${folderName},
          '0 3 * * *', true) returning id`);
    const cache = await service("redis", "cache");
    const moved = await service("redis", "moved", { dataVolume: "old-redis" });
    const web = await service("application", "web");
    const own = await schedule(cache, "cache-abc-data");
    const old = await schedule(moved, "old-redis");
    const other = await schedule(cache, "cache-abc-extra", "extra");
    const files = await schedule(web, "web-abc-files");

    const run = (key: string, scheduleId: string | null, folderName: string | null) =>
      id(sql`
        insert into backup_run (workspace_id, schedule_id, service_id, operation, kind,
          service_kind, service_name, app_name, project_name, environment_name, destination_id,
          destination_name, trigger, status, file_key, folder)
        values (${workspace}, ${scheduleId}, ${web}, 'backup', 'volume', 'application', 'web',
          'web-abc', 'Shop', 'production', ${destination}, 'Offsite', 'schedule', 'succeeded',
          ${key}, ${folderName}) returning id`);
    const kept = await run("web-abc/daily/2.tar.gz", files, null);
    const deleted = await run("web-abc/daily/1.tar.gz", files, null);
    const byHand = await run("web-abc/manual/1.tar.gz", null, "manual");
    await sql`
      insert into backup_file (schedule_id, key) values (${files}, 'web-abc/daily/2.tar.gz')`.execute(
      current.db,
    );

    await migrate(current.db, { directory: MIGRATIONS_DIR });

    const schedules = await sql<{ id: string; kind: string; volume_name: string | null }>`
      select id, kind, volume_name, stop_service from backup_schedule`.execute(current.db);
    const of = (scheduleId: string) => schedules.rows.find((row) => row.id === scheduleId);
    expect(of(own)).toMatchObject({ kind: "database", volume_name: null, stop_service: false });
    expect(of(old)).toMatchObject({ kind: "database", volume_name: null });
    expect(of(other)).toMatchObject({ kind: "volume", volume_name: "cache-abc-extra" });
    expect(of(files)).toMatchObject({ kind: "volume", stop_service: true });

    const gone = await sql<{ id: string }>`
      select id from backup_run where file_deleted_at is not null`.execute(current.db);
    expect(gone.rows.map((row) => row.id)).toEqual([deleted]);
    expect([kept, byHand]).not.toContain(deleted);
  });
});
