import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { migrate } from "../src/db/migrate.ts";
import { finishDeployment } from "../src/deploys/queue.ts";
import { createTestDatabase, MIGRATIONS_DIR } from "./support/database.ts";
import { type Browser, personIdOf, setUpNamedOwner } from "./support/harness.ts";
import {
  addMember,
  createProjectsHarness,
  giveAccess,
  makeProject,
  makeService,
  type ProjectsHarness,
  workspaceIdOf,
} from "./support/projects.ts";

/**
 * The first deployment (spec 57): the guide reads where the workspace stands, goes for one person
 * when they dismiss it and for everyone once something is live, and the thank you is shown once,
 * to the person whose deployment was the first.
 */

setDefaultTimeout(120_000);

let p: ProjectsHarness;
let owner: Browser;
const OWNER = "owner@example.com";

beforeAll(async () => {
  p = await createProjectsHarness();
});

afterAll(async () => {
  await p.drop();
});

beforeEach(async () => {
  await p.reset();
  owner = await setUpNamedOwner(p.h);
});

const db = () => p.h.test.db;
const guide = async (browser: Browser) => (await browser.get("/first-deployment")).body.guide;
const starNote = async (browser: Browser) => (await browser.get("/workspace")).body.starNote;

async function app(environmentId: string, name = "web", more: Record<string, unknown> = {}) {
  const made = await makeService(owner, environmentId, { kind: "application", name, ...more });
  return made.service as { id: string; projectId: string; environmentId: string };
}

/** A deployment of the service that ends as given, asked for by `by` (null: a push). */
async function deployment(
  serviceId: string,
  by: string | null,
  outcome: "active" | "failed" = "active",
  previewOf: string | null = null,
): Promise<void> {
  const row = await db()
    .insertInto("deployment")
    .columns([
      "workspace_id",
      "service_id",
      "project_id",
      "environment_id",
      "service_kind",
      "service_name",
      "app_name",
      "project_name",
      "environment_name",
      "server_id",
      "server_name",
      "status",
      "trigger",
      "requested_by",
      "preview_of",
    ])
    .expression((eb) =>
      eb
        .selectFrom("service as s")
        .innerJoin("project as pr", "pr.id", "s.project_id")
        .select([
          "s.workspace_id",
          "s.id",
          "s.project_id",
          "s.environment_id",
          "s.kind",
          "s.name",
          "s.app_name",
          "pr.name as project_name",
          sql<string>`'development'`.as("environment_name"),
          sql<null>`null::uuid`.as("server_id"),
          sql<string>`'prod-1'`.as("server_name"),
          sql<"building">`'building'`.as("status"),
          sql<"manual">`${by ? "manual" : "push"}`.as("trigger"),
          sql<string | null>`${by}::uuid`.as("requested_by"),
          sql<string | null>`${previewOf}::uuid`.as("preview_of"),
        ])
        .where("s.id", "=", serviceId),
    )
    .returning("id")
    .executeTakeFirstOrThrow();
  await finishDeployment(
    db(),
    row.id,
    outcome === "active"
      ? { status: "active", containerName: null, image: null }
      : { status: "failed", error: "It broke." },
  );
}

describe("the guide", () => {
  test("follows what is there: nothing, a project, a service, a deployment", async () => {
    expect(await guide(owner)).toEqual({
      can: { addServer: true, createProject: true },
      place: null,
      service: null,
    });
    const old = await makeProject(owner, "Old");
    const { projectId, environments } = await makeProject(owner, "New", ["staging"]);
    const development = environments.development as string;
    expect((await guide(owner)).place).toEqual({
      projectId,
      projectName: "New",
      environmentId: development,
    });

    // A database is no app, so it neither ticks the step nor ends the guide.
    const cache = await makeService(owner, old.environments.development as string, {
      kind: "redis",
      name: "cache",
    });
    await deployment(cache.service.id, await personIdOf(p.h, OWNER));
    expect((await guide(owner)).service).toBeNull();

    const web = await app(development);
    expect((await guide(owner)).service).toMatchObject({ name: "web", deploying: false });
    await deployment(web.id, await personIdOf(p.h, OWNER), "failed");
    // The one that was deployed, not its copy in staging.
    expect((await guide(owner)).service).toEqual({
      id: web.id,
      name: "web",
      projectId,
      environmentId: development,
      deploying: false,
    });
    await deployment(web.id, await personIdOf(p.h, OWNER));
    expect(await guide(owner)).toBeNull();
    // It stays gone when that service is deleted with its history.
    await db().deleteFrom("deployment").execute();
    await db().deleteFrom("service").execute();
    expect(await guide(owner)).toBeNull();
  });

  test("is dismissed for one person in one workspace", async () => {
    const admin = await addMember(p.h, owner, "maya@example.com", { role: "admin" });
    expect((await owner.post("/first-deployment/dismiss", {})).status).toBe(200);
    expect((await owner.post("/first-deployment/dismiss", {})).status).toBe(200);
    expect(await guide(owner)).toBeNull();
    expect(await guide(admin)).not.toBeNull();
    expect((await p.h.browser().post("/first-deployment/dismiss", {})).status).toBe(401);
  });

  test("shows a member only what they may do, and nothing to someone who can't", async () => {
    const { projectId, environments } = await makeProject(owner, "Shop");
    await makeProject(owner, "Secret");
    const member = await addMember(p.h, owner, "maya@example.com", {
      scope: { projectIds: [projectId] },
    });
    expect(await guide(member)).toBeNull();
    await giveAccess(p.h, owner, "maya@example.com", {
      capabilities: ["services.create"],
      scope: { projectIds: [projectId] },
    });
    expect(await guide(member)).toEqual({
      can: { addServer: false, createProject: false },
      place: { projectId, projectName: "Shop", environmentId: environments.development },
      service: null,
    });
  });
});

describe("the thank you", () => {
  test("goes to the person whose deployment was the first, until they end it", async () => {
    const maya = await addMember(p.h, owner, "maya@example.com", { role: "admin" });
    const { environments } = await makeProject(owner, "Shop");
    const web = await app(environments.development as string);
    expect(await starNote(maya)).toBe(false);
    await deployment(web.id, await personIdOf(p.h, "maya@example.com"));
    expect(await starNote(maya)).toBe(true);
    expect(await starNote(owner)).toBe(false);
    // The next deployment changes nothing.
    await deployment(web.id, await personIdOf(p.h, OWNER));
    expect(await starNote(owner)).toBe(false);
    expect(await starNote(maya)).toBe(true);
    expect((await maya.post("/first-deployment/star-note/end", {})).status).toBe(200);
    expect(await starNote(maya)).toBe(false);
    // Ended for good: another workspace's first deployment doesn't bring it back.
    await db()
      .updateTable("workspace")
      .set({ first_deployed_by: await personIdOf(p.h, "maya@example.com") })
      .execute();
    expect(await starNote(maya)).toBe(false);
  });

  test("a push, a preview or an old deployment has nobody to thank", async () => {
    const { environments } = await makeProject(owner, "Shop");
    const web = await app(environments.development as string);
    const me = await personIdOf(p.h, OWNER);
    const workspaceId = await workspaceIdOf(owner);
    const first = () =>
      db()
        .selectFrom("workspace")
        .select(["first_deployed_at", "first_deployed_by"])
        .where("id", "=", workspaceId)
        .executeTakeFirstOrThrow();
    await deployment(web.id, me, "active", web.id);
    expect((await first()).first_deployed_at).toBeNull();
    await deployment(web.id, null);
    expect(await first()).toMatchObject({ first_deployed_by: null });
    expect((await first()).first_deployed_at).toBeInstanceOf(Date);
    expect(await starNote(owner)).toBe(false);
    await db()
      .updateTable("workspace")
      .set({ first_deployed_by: me, first_deployed_at: sql<Date>`now() - interval '31 days'` })
      .execute();
    expect(await starNote(owner)).toBe(false);
  });

  test("services that came running from elsewhere end the guide and thank nobody", async () => {
    const { environments } = await makeProject(owner, "Shop");
    const web = await app(environments.development as string);
    const next = await app(environments.development as string, "api");
    await db().updateTable("service").set({ status: "running" }).where("id", "=", web.id).execute();
    expect(await guide(owner)).toBeNull();
    await deployment(next.id, await personIdOf(p.h, OWNER));
    expect(await starNote(owner)).toBe(false);
  });
});

describe("the update (1016)", () => {
  test("workspaces that already run something show neither; an empty one still has its guide", async () => {
    const current = await createTestDatabase();
    const folder = await mkdtemp(join(tmpdir(), "nearzero-1016-"));
    try {
      for (const name of await readdir(MIGRATIONS_DIR)) {
        if (name.endsWith(".sql") && Number(name.slice(0, 4)) < 1016)
          await copyFile(join(MIGRATIONS_DIR, name), join(folder, name));
      }
      await migrate(current.db, { directory: folder });
      const workspace = async (slug: string) => {
        const { rows } = await sql<{ id: string }>`
          insert into workspace (name, slug) values (${slug}, ${slug}) returning id
        `.execute(current.db);
        return rows[0]?.id as string;
      };
      const [deployed, imported, database, emptied, failedOnce] = [
        await workspace("deployed"),
        await workspace("imported"),
        await workspace("database"),
        await workspace("emptied"),
        await workspace("failed-once"),
      ];
      const ran = async (id: string, kind: string, status: string, container?: string) =>
        sql`insert into deployment (workspace_id, service_kind, service_name, app_name, project_name,
            environment_name, server_name, status, trigger, finished_at, container_name)
          values (${id}, ${kind}, 'web', 'web-1', 'Shop', 'production', 'prod-1', ${status}, 'manual',
            '2026-01-02T03:04:05Z', ${container ?? null})`.execute(current.db);
      // Its only app was live once and has been deleted; the other's never got that far.
      await ran(emptied, "application", "removed", "web-1.1");
      await ran(failedOnce, "application", "removed");
      await ran(deployed, "application", "previous");
      await ran(database, "postgres", "active");
      await ran(database, "application", "failed");
      const { rows } = await sql<{ project: string; environment: string }>`
        with p as (insert into project (workspace_id, name) values (${imported}, 'Shop') returning id),
          e as (insert into environment (workspace_id, project_id, name, is_default)
            select ${imported}, id, 'production', true from p returning id, project_id)
        select project_id as project, id as environment from e
      `.execute(current.db);
      await sql`insert into service (workspace_id, project_id, environment_id, kind, name,
          app_name_base, app_name, status, settings)
        values (${imported}, ${rows[0]?.project}, ${rows[0]?.environment}, 'compose', 'web', 'web',
          'web-abc123', 'running', '{}')`.execute(current.db);
      await migrate(current.db, { directory: MIGRATIONS_DIR });
      const after = await sql<{ slug: string; at: Date | null; by: string | null }>`
        select slug, first_deployed_at as at, first_deployed_by as by from workspace order by slug
      `.execute(current.db);
      expect(after.rows.map((row) => [row.slug, row.at !== null, row.by])).toEqual([
        ["database", false, null],
        ["deployed", true, null],
        ["emptied", true, null],
        ["failed-once", false, null],
        ["imported", true, null],
      ]);
      expect(after.rows[1]?.at?.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    } finally {
      await current.drop();
      await rm(folder, { recursive: true, force: true });
    }
  });
});
