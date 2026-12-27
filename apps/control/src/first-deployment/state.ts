import { sql } from "kysely";
import type { Db } from "../db/database.ts";
import { SUCCESSFUL_STATUSES } from "../deploys/kept-versions.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import { environmentTarget, serviceTarget } from "../projects/objects.ts";
import type { ControlServices } from "../services.ts";

/**
 * The first deployment (spec 57): the guide on the Projects page, which reads where the
 * workspace stands from what is there, and the thank you to the person whose deployment was the
 * first. An app or a Compose service counts; a database or a preview doesn't.
 */

/** The thank you goes away by itself after this long. */
const STAR_NOTE_DAYS = 30;

const COUNTED_KINDS = ["application", "compose"] as const;

const NOTHING = "00000000-0000-0000-0000-000000000000";

/**
 * Whether the workspace already ran an app or a Compose service: a successful deployment, or a
 * service that runs without one (it came from another install). `but` is the deployment that
 * asks and its service, which don't count.
 */
async function deployedBefore(
  db: Db,
  workspaceId: string,
  but?: { deploymentId: string; serviceId: string | null },
): Promise<boolean> {
  const deployment = await db
    .selectFrom("deployment")
    .select("id")
    .where("workspace_id", "=", workspaceId)
    .where("service_kind", "in", [...COUNTED_KINDS])
    .where("preview_of", "is", null)
    .where("status", "in", [...SUCCESSFUL_STATUSES])
    .where("id", "!=", but?.deploymentId ?? NOTHING)
    .limit(1)
    .executeTakeFirst();
  if (deployment) return true;
  const service = await db
    .selectFrom("service")
    .select("id")
    .where("workspace_id", "=", workspaceId)
    .where("kind", "in", [...COUNTED_KINDS])
    .where("preview_of", "is", null)
    .where("status", "in", ["running", "stopped"])
    .where("id", "!=", but?.serviceId ?? NOTHING)
    .limit(1)
    .executeTakeFirst();
  return service !== undefined;
}

/**
 * A deployment just went live: when it is the workspace's first, that is saved with who asked
 * for it. A project that came from another workspace brings its history along, so the next
 * deployment there is nobody's first.
 */
export async function noteFirstDeployment(db: Db, deploymentId: string): Promise<void> {
  const row = await db
    .selectFrom("deployment as d")
    .innerJoin("workspace as w", "w.id", "d.workspace_id")
    .select(["d.workspace_id", "d.service_id", "d.requested_by"])
    .where("d.id", "=", deploymentId)
    .where("d.service_kind", "in", [...COUNTED_KINDS])
    .where("d.preview_of", "is", null)
    .where("w.first_deployed_at", "is", null)
    .executeTakeFirst();
  if (!row) return;
  const earlier = await deployedBefore(db, row.workspace_id, {
    deploymentId,
    serviceId: row.service_id,
  });
  await db
    .updateTable("workspace")
    .set({
      first_deployed_at: sql<Date>`now()`,
      first_deployed_by: earlier ? null : row.requested_by,
    })
    .where("id", "=", row.workspace_id)
    .where("first_deployed_at", "is", null)
    .execute();
}

// ---- The guide

export interface GuideService {
  id: string;
  name: string;
  projectId: string;
  environmentId: string;
  /** Its newest deployment is waiting or running. */
  deploying: boolean;
}

export interface GuideView {
  can: { addServer: boolean; createProject: boolean };
  /** Where something new goes: the newest project the person can add services to. */
  place: { projectId: string; projectName: string; environmentId: string } | null;
  /** The newest app or Compose service the person can see. */
  service: GuideService | null;
}

/** The guide for this person, or null when it has nothing to do for them (spec 57.1). */
export async function guideFor(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<GuideView | null> {
  const { db } = services;
  const workspaceId = actor.workspace.id;
  const workspace = await db
    .selectFrom("workspace")
    .select("first_deployed_at")
    .where("id", "=", workspaceId)
    .executeTakeFirst();
  if (!workspace || workspace.first_deployed_at) return null;
  const dismissed = await db
    .selectFrom("guide_dismissal")
    .select("person_id")
    .where("workspace_id", "=", workspaceId)
    .where("person_id", "=", actor.personId)
    .executeTakeFirst();
  if (dismissed || (await deployedBefore(db, workspaceId))) return null;

  const environments = await db
    .selectFrom("environment as e")
    .innerJoin("project as p", "p.id", "e.project_id")
    .select(["e.id", "e.project_id", "p.name as project_name"])
    .where("e.workspace_id", "=", workspaceId)
    .orderBy("p.created_at", "desc")
    .orderBy("e.is_default", "desc")
    .orderBy("e.created_at")
    .execute();
  const open = environments.find((row) =>
    actor.access.can("service.create", environmentTarget(row)),
  );
  const can = {
    addServer: actor.access.can("servers.add"),
    createProject: actor.access.can("project.create"),
  };
  if (!open && !can.createProject) return null;
  return {
    can,
    place: open
      ? { projectId: open.project_id, projectName: open.project_name, environmentId: open.id }
      : null,
    service: await newestService(services, actor),
  };
}

async function newestService(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<GuideService | null> {
  const rows = await services.db
    .selectFrom("service as s")
    .select(["s.id", "s.name", "s.project_id", "s.environment_id", "s.status"])
    .where("s.workspace_id", "=", actor.workspace.id)
    .where("s.kind", "in", [...COUNTED_KINDS])
    .where("s.preview_of", "is", null)
    .where("s.deleting_run_id", "is", null)
    // One that was deployed before its copies in other environments, which are as new.
    .orderBy(
      (eb) =>
        eb.exists(
          eb.selectFrom("deployment as d").select("d.id").whereRef("d.service_id", "=", "s.id"),
        ),
      "desc",
    )
    .orderBy("s.created_at", "desc")
    .execute();
  const row = rows.find((item) => actor.access.can("service.see", serviceTarget(item)));
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    projectId: row.project_id,
    environmentId: row.environment_id,
    deploying: row.status === "deploying",
  };
}

/** Hides the guide for this person in this workspace, for good. */
export async function dismissGuide(db: Db, actor: WorkspaceActor): Promise<void> {
  await db
    .insertInto("guide_dismissal")
    .values({ person_id: actor.personId, workspace_id: actor.workspace.id })
    .onConflict((conflict) => conflict.columns(["person_id", "workspace_id"]).doNothing())
    .execute();
}

// ---- The thank you

/** Whether this person sees the thank you in this workspace now (spec 57.2). */
export async function showsStarNote(db: Db, actor: WorkspaceActor): Promise<boolean> {
  const row = await db
    .selectFrom("workspace as w")
    .innerJoin("person as p", "p.id", "w.first_deployed_by")
    .select("w.id")
    .where("w.id", "=", actor.workspace.id)
    .where("p.id", "=", actor.personId)
    .where("p.star_note_ended_at", "is", null)
    .where("w.first_deployed_at", ">", sql<Date>`now() - make_interval(days => ${STAR_NOTE_DAYS})`)
    .executeTakeFirst();
  return row !== undefined;
}

/** Ends the thank you for this person, in every workspace. */
export async function endStarNote(db: Db, personId: string): Promise<void> {
  await db
    .updateTable("person")
    .set({ star_note_ended_at: new Date() })
    .where("id", "=", personId)
    .where("star_note_ended_at", "is", null)
    .execute();
}
