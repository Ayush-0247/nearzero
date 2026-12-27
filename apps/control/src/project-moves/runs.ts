import {
  AppError,
  MOVING_REFUSAL,
  type MoveChoices,
  type MovePlan,
  type MoveTargetView,
  type ProjectMoveView,
  type StartMoveRequest,
  serverMovingMessage,
} from "@nearzero/shared";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { runningProjectRun } from "../deletion/state.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import type { SignInFacts } from "../identity/sign-in-rules.ts";
import { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../log.ts";
import { isOurId } from "../projects/objects.ts";
import type { ControlServices } from "../services.ts";
import { membershipRole } from "../workspaces/workspaces.ts";
import { serversMoving } from "./held.ts";
import {
  buildMove,
  busyBlockers,
  listed,
  type MoveModel,
  moveDestination,
  moveTargets,
} from "./plan.ts";
import { letGo } from "./pushes.ts";
import { addNotes, endMove, loadItems, loadMove, MOVE_JOB, type MoveRow } from "./store.ts";

/**
 * Starting a move, following it and cancelling it (spec 55.2, 55.5). A move runs in the
 * background; the person can close the page, and whoever may follow it sees the same.
 */

export async function listMoveTargets(
  services: ControlServices,
  actor: WorkspaceActor,
  session: SignInFacts,
  projectId: string,
): Promise<MoveTargetView[]> {
  await actor.access.require("project.move", { kind: "project", id: projectId });
  return moveTargets(services, actor, session);
}

export async function planMove(
  services: ControlServices,
  actor: WorkspaceActor,
  session: SignInFacts,
  projectId: string,
  choices: MoveChoices,
  signal?: AbortSignal,
): Promise<MovePlan> {
  await actor.access.require("project.move", { kind: "project", id: projectId });
  const to = await moveDestination(services, actor, session, choices.workspaceId);
  const model = await buildMove(services, {
    from: actor.workspace,
    to,
    projectId,
    choices,
    measure: true,
    ...(signal ? { signal } : {}),
  });
  return model.plan;
}

const CHANGED =
  "This changed after you read it, so nothing was moved. Read it again and try once more.";

export async function startMove(
  services: ControlServices,
  actor: WorkspaceActor,
  session: SignInFacts,
  projectId: string,
  input: StartMoveRequest,
): Promise<ProjectMoveView> {
  const { db } = services;
  await actor.access.require("project.move", { kind: "project", id: projectId });
  const to = await moveDestination(services, actor, session, input.workspaceId);
  const model = await buildMove(services, {
    from: actor.workspace,
    to,
    projectId,
    choices: input,
    measure: true,
  });
  const { plan } = model;
  if (input.confirm.trim() !== plan.project.name) {
    const message = `Type the project name, ${plan.project.name}, to confirm.`;
    throw new AppError("invalid_request", message, { fields: { confirm: message } });
  }
  if (!plan.canMove) throw new AppError("conflict", plan.blockers.join(" "));
  if (plan.fingerprint !== input.fingerprint) throw new AppError("conflict", CHANGED);
  const moveId = await db
    .transaction()
    .execute((trx) => writeMove(trx, services.log, actor, model, input.deleteOld));
  await recordAudit(db, services.log, auditActor(actor), {
    action: "project.move-started",
    workspaceId: actor.workspace.id,
    target: { kind: "project", id: projectId },
    details: { name: plan.project.name, to: to.name, services: plan.items.length },
  });
  return viewOf(db, (await loadMove(db, moveId)) as MoveRow, actor.personId);
}

/** Holds the project and writes the move with its job, if nothing changed since the plan. */
async function writeMove(
  trx: Db,
  log: Logger,
  actor: WorkspaceActor,
  model: MoveModel,
  deleteOld: boolean,
): Promise<string> {
  const { plan, items } = model;
  const serverIds = [...model.busy.servers.keys()].sort();
  if (serverIds.length > 0) {
    await trx
      .selectFrom("server")
      .select("id")
      .where("id", "in", serverIds)
      .orderBy("id")
      .forUpdate()
      .execute();
  }
  const project = await trx
    .selectFrom("project")
    .select(["id", "name", "moving_id"])
    .where("id", "=", plan.project.id)
    .where("workspace_id", "=", actor.workspace.id)
    .forUpdate()
    .executeTakeFirst();
  if (!project || project.name !== plan.project.name) throw new AppError("conflict", CHANGED);
  if (project.moving_id) throw new AppError("conflict", MOVING_REFUSAL);
  if (await runningProjectRun(trx, project.id)) {
    throw new AppError("conflict", `${project.name} is being deleted.`);
  }
  const rows = await trx
    .selectFrom("service")
    .select(["id", "server_id", "status", "preview_of"])
    .where("project_id", "=", project.id)
    .orderBy("id")
    .forUpdate()
    .execute();
  const planned = new Map(items.map((item) => [item.row.id, item]));
  const own = rows.filter((row) => row.preview_of === null);
  const same =
    own.length === items.length &&
    own.every((row) => {
      const item = planned.get(row.id);
      return item && item.row.server_id === row.server_id && item.row.status === row.status;
    });
  const previews = rows.filter((row) => row.preview_of !== null).map((row) => row.id);
  if (!same || previews.some((id) => !model.busy.previews.includes(id))) {
    throw new AppError("conflict", CHANGED);
  }
  const busy = await busyBlockers(trx, log, model.busy);
  if (busy.length > 0) throw new AppError("conflict", busy.join(" "));
  const moving = await serversMoving(trx, serverIds);
  for (const id of moving) {
    throw new AppError("conflict", serverMovingMessage(model.busy.servers.get(id) ?? "a server"));
  }
  const bring = model.bring.map((server) => server.serverId);
  if (bring.length > 0) {
    const other = await trx
      .selectFrom("service")
      .select("id")
      .where("server_id", "in", bring)
      .where("project_id", "!=", project.id)
      .executeTakeFirst();
    if (other) throw new AppError("conflict", CHANGED);
  }
  const choices: MoveChoices = {
    workspaceId: plan.to.id,
    servers: Object.fromEntries(
      plan.servers.flatMap((server) =>
        server.way ? [[server.id, { way: server.way, serverId: server.to?.id ?? null }]] : [],
      ),
    ),
    destinationId: model.destinationId,
    deleteOld,
  };
  const move = await trx
    .insertInto("project_move")
    .values({
      project_id: project.id,
      project_name: project.name,
      from_workspace_id: actor.workspace.id,
      from_workspace_name: actor.workspace.name,
      to_workspace_id: plan.to.id,
      to_workspace_name: plan.to.name,
      requested_by: actor.personId,
      choices: JSON.stringify(choices),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (items.length > 0) {
    await trx
      .insertInto("project_move_item")
      .values(
        items.map((item, position) => ({
          move_id: move.id,
          position,
          service_id: item.row.id,
          service_name: item.row.name,
          kind: item.row.kind,
          app_name: item.row.app_name,
          environment_name: item.row.environment_name,
          from_server_id: item.row.server_id,
          way: item.way ?? "bring",
          to_server_id: item.way === "copy" ? item.toServerId : null,
          was_running: item.running,
          commit_hash: item.commit,
        })),
      )
      .execute();
  }
  await trx
    .updateTable("project")
    .set({ moving_id: move.id })
    .where("id", "=", project.id)
    .execute();
  await trx
    .updateTable("service")
    .set({ moving_id: move.id })
    .where("project_id", "=", project.id)
    .execute();
  // Written with the move, so there is never one without its job.
  const job = await enqueueMove(trx, move.id, "first");
  await trx.updateTable("project_move").set({ job_id: job.id }).where("id", "=", move.id).execute();
  return move.id;
}

function enqueueMove(db: Db, moveId: string, run: "first" | "again") {
  return new JobQueue(db, { workerId: "control-api" }).enqueue({
    kind: MOVE_JOB,
    payload: { moveId },
    maxAttempts: 50,
    idempotencyKey: `project-move:${moveId}:${run}`,
  });
}

const GAVE_UP = "Nearzero had to give up on this move.";

/**
 * A move whose job gave up gets one more: before the switch it puts everything back, after it
 * it finishes what is left. Should that one give up as well, the project is let go of.
 */
export async function reviveMoves(db: Db, log: Logger): Promise<void> {
  const lost = await db
    .selectFrom("project_move as m")
    .leftJoin("job as j", "j.id", "m.job_id")
    .select(["m.id", "m.switched_at", "m.job_id", "m.from_workspace_id", "m.to_workspace_id"])
    .where("m.state", "=", "running")
    .where((eb) => eb.or([eb("j.id", "is", null), eb("j.state", "not in", ["queued", "running"])]))
    .execute();
  for (const move of lost) {
    const again = await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("project_move")
        .select(["state", "job_id"])
        .where("id", "=", move.id)
        .forUpdate()
        .executeTakeFirst();
      if (row?.state !== "running" || row.job_id !== move.job_id) return true;
      const job = await enqueueMove(trx, move.id, "again");
      if (!job.created) return false;
      await trx
        .updateTable("project_move")
        .set((eb) => ({
          job_id: job.id,
          ...(move.switched_at ? {} : { error: eb.fn.coalesce("error", eb.val(GAVE_UP)) }),
        }))
        .where("id", "=", move.id)
        .execute();
      return true;
    });
    if (again) continue;
    log.error("a move to another workspace gave up twice", { moveId: move.id });
    const items = await loadItems(db, move.id);
    const down = move.switched_at
      ? items.filter((item) => item.way === "copy" && item.state !== "done")
      : items.filter((item) => item.stopped.length > 0);
    await addNotes(
      db,
      move.id,
      down.length === 0
        ? []
        : [`${listed(down.map((item) => item.service_name))} may not be running. Deploy again.`],
    );
    await letGo(
      db,
      log,
      move.id,
      move.switched_at ? move.to_workspace_id : move.from_workspace_id,
      items.map((item) => item.service_id),
    );
    await endMove(db, move.id, move.switched_at ? "done" : "failed");
  }
}

function moveNotFound(): AppError {
  return new AppError(
    "not_found",
    "This move doesn't exist in this workspace, or you don't have access to it.",
  );
}

/** Whoever started it, and the owners and admins of either workspace. */
async function followed(
  services: ControlServices,
  actor: WorkspaceActor,
  moveId: string,
): Promise<MoveRow> {
  const move = isOurId(moveId) ? await loadMove(services.db, moveId) : null;
  if (!move) throw moveNotFound();
  const here = actor.workspace.id;
  if (here !== move.from_workspace_id && here !== move.to_workspace_id) throw moveNotFound();
  if (move.requested_by !== actor.personId && !isWorkspaceAdmin(actor.role)) throw moveNotFound();
  return move;
}

export async function getMove(
  services: ControlServices,
  actor: WorkspaceActor,
  moveId: string,
): Promise<ProjectMoveView> {
  return viewOf(services.db, await followed(services, actor, moveId), actor.personId);
}

/** The project's last move, for the page that shows how it went; null when it never moved. */
export async function latestMove(
  services: ControlServices,
  actor: WorkspaceActor,
  projectId: string,
): Promise<ProjectMoveView | null> {
  if (!isOurId(projectId)) throw moveNotFound();
  const row = await services.db
    .selectFrom("project_move")
    .select("id")
    .where("project_id", "=", projectId)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!row) {
    await actor.access.require("project.see", { kind: "project", id: projectId });
    return null;
  }
  return getMove(services, actor, row.id);
}

export async function cancelMove(
  services: ControlServices,
  actor: WorkspaceActor,
  moveId: string,
): Promise<ProjectMoveView> {
  const { db } = services;
  const move = await followed(services, actor, moveId);
  // The switch locks this row and looks again, so a move is cancelled or switched, never both.
  const asked = await db
    .updateTable("project_move")
    .set({ cancel_requested_at: new Date() })
    .where("id", "=", move.id)
    .where("state", "=", "running")
    .where("switched_at", "is", null)
    .where("cancel_requested_at", "is", null)
    .where("error", "is", null)
    .returning("id")
    .executeTakeFirst();
  const now = (await loadMove(db, move.id)) as MoveRow;
  if (!asked && now.cancel_requested_at === null) {
    throw new AppError(
      "conflict",
      now.switched_at
        ? `${now.project_name} is in ${now.to_workspace_name} already, so this can't be cancelled any more.`
        : "This move is over already.",
    );
  }
  if (asked) {
    await recordAudit(db, services.log, auditActor(actor), {
      action: "project.move-cancelled",
      workspaceId: move.from_workspace_id,
      target: { kind: "project", id: move.project_id },
      details: { name: move.project_name },
    });
  }
  return viewOf(db, now, actor.personId);
}

function messageOf(move: MoveRow, failed: number): string {
  const { project_name: project, to_workspace_name: to } = move;
  if (move.state === "done") {
    return failed > 0
      ? `${project} is in ${to} now, but not everything is running yet.`
      : `${project} is in ${to} now.`;
  }
  if (move.state === "cancelled") return "The move was cancelled. Nothing was moved.";
  if (move.state === "failed") return "Nothing was moved.";
  if (move.phase === "undoing") return "Putting everything back.";
  if (move.cancel_requested_at && !move.switched_at) return "Cancelling.";
  switch (move.phase) {
    case "stopping":
      return "Stopping the services, so their data stays as it is.";
    case "copying":
      return "Copying the data.";
    case "switching":
      return `Handing the project over to ${to}.`;
    case "deploying":
      return `${project} is in ${to} now. Its services are starting.`;
    case "cleaning":
      return "Finishing.";
    default:
      return "Checking that everything is ready.";
  }
}

async function slugFor(
  db: Db,
  workspaceId: string | null,
  personId: string,
): Promise<string | null> {
  if (!workspaceId || !(await membershipRole(db, workspaceId, personId))) return null;
  const row = await db
    .selectFrom("workspace")
    .select("slug")
    .where("id", "=", workspaceId)
    .executeTakeFirst();
  return row?.slug ?? null;
}

async function viewOf(db: Db, move: MoveRow, personId: string): Promise<ProjectMoveView> {
  const [items, fromSlug, toSlug] = await Promise.all([
    loadItems(db, move.id),
    slugFor(db, move.from_workspace_id, personId),
    slugFor(db, move.to_workspace_id, personId),
  ]);
  const running = move.state === "running";
  const switched = move.switched_at !== null;
  const undoing = move.error !== null || move.cancel_requested_at !== null;
  return {
    id: move.id,
    state: move.state,
    phase: move.phase,
    project: { id: move.project_id, name: move.project_name },
    from: { name: move.from_workspace_name, slug: fromSlug },
    to: { name: move.to_workspace_name, slug: toSlug },
    waitingFor: running ? move.waiting_for : null,
    switched,
    canCancel: running && !switched && !undoing,
    cancelling: running && !switched && move.cancel_requested_at !== null,
    items: items.map((item) => ({
      serviceId: item.service_id,
      name: item.service_name,
      kind: item.kind,
      environmentName: item.environment_name,
      copies: item.way === "copy",
      state: item.state,
      totalBytes: item.total_bytes,
      copiedBytes: item.copied_bytes,
      error: item.error,
    })),
    message: messageOf(move, items.filter((item) => item.state === "failed").length),
    error: move.error,
    notes: move.notes,
    createdAt: move.created_at.toISOString(),
    finishedAt: move.finished_at?.toISOString() ?? null,
  };
}
