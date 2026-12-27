import { ACCESS_MESSAGES, AppError, BACKUP_MESSAGES, copyName } from "@nearzero/shared";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { environmentTarget, serviceTarget } from "../projects/objects.ts";
import { grantToCreator, refreshAccess } from "../projects/scope.ts";
import { choosePlacement, mayDeployToHost, serverIdOut } from "../services/placement.ts";
import {
  insertDatabaseBeside,
  nameTaken,
  type ServiceRow,
  translateUniqueViolation,
} from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { RunReaders } from "./readers.ts";
import { insertRestoreRun, type NewRun, type RunRow, type RunView } from "./runs.ts";

/**
 * Restoring a database's backup into a new database beside it (spec 53.4), which leaves the live
 * one alone. The new database and its restore are added together; the restore's job deploys it and
 * loads the backup once it has started (job.ts).
 */

export interface StartedRestore {
  run: RunView;
  message: string;
  /** A restore into a new database: that database. */
  newService?: { id: string; name: string };
}

const environmentOf = (row: ServiceRow) =>
  environmentTarget({ id: row.environment_id, project_id: row.project_id });

/**
 * What it needs besides the right to restore: to add services to the environment, on this server,
 * and to deploy. Whoever may deploy a database may open its terminal, so nobody reads through a
 * copy what they can't read in the original.
 */
export async function requireNewDatabaseRights(
  db: Db,
  actor: WorkspaceActor,
  row: ServiceRow,
): Promise<void> {
  await actor.access.require("service.create", { kind: "environment", id: row.environment_id });
  await actor.access.require("service.deploy", { kind: "service", id: row.id });
  await choosePlacement(db, actor, serverIdOut(row.server_id));
}

/** The name the panel offers for a new database, or null when this person can't add one here. */
export async function newDatabaseName(
  services: ControlServices,
  actor: WorkspaceActor,
  row: ServiceRow,
): Promise<string | null> {
  const { access } = actor;
  // The Nearzero host only while it takes new services (spec 58).
  if (
    row.server_id === null
      ? !(await mayDeployToHost(services.db, actor))
      : !access.seesServer(row.server_id)
  ) {
    return null;
  }
  if (!access.can("service.create", environmentOf(row))) return null;
  if (!access.can("service.deploy", serviceTarget(row))) return null;
  for (let number = 1; number <= 20; number++) {
    const name = copyName(row.name, number);
    if (!(await nameTaken(services.db, row.environment_id, name))) return name;
  }
  return copyName(row.name);
}

/** Adds the new database and the restore that loads the backup into it, both or neither. */
export async function restoreIntoNew(
  services: ControlServices,
  actor: WorkspaceActor,
  source: ServiceRow,
  name: string,
  wanted: NewRun,
): Promise<StartedRestore> {
  const { db } = services;
  let made: { copy: ServiceRow; run: RunRow };
  try {
    made = await db.transaction().execute(async (trx) => {
      const copy = await insertDatabaseBeside(trx, services, source, {
        name,
        createdBy: actor.personId,
        // Its variables only for someone who can read them where they are.
        copyVariables: actor.access.can("service.variables", serviceTarget(source)),
      });
      const run = await insertRestoreRun(trx, {
        ...wanted,
        serviceId: copy.id,
        serviceName: copy.name,
        appName: copy.app_name,
        copyOf: source.id,
      });
      return { copy, run };
    });
  } catch (thrown) {
    const error = translateUniqueViolation(thrown);
    if (error instanceof AppError && error.message === ACCESS_MESSAGES.nameTaken) {
      throw new AppError("conflict", error.message, { fields: { newName: error.message } });
    }
    throw error;
  }
  const { copy, run } = made;
  if (await grantToCreator(db, actor, [serviceTarget(copy)])) await refreshAccess(services, actor);
  const by = auditActor(actor);
  const target = { kind: "service", id: copy.id } as const;
  await recordAudit(db, services.log, by, {
    action: "service.created",
    workspaceId: actor.workspace.id,
    target,
    details: {
      kind: copy.kind,
      name: copy.name,
      environment: wanted.environmentName,
      appName: copy.app_name,
      alsoAddedTo: [],
    },
  });
  await recordAudit(db, services.log, by, {
    action: "backup.restore-requested",
    workspaceId: actor.workspace.id,
    target,
    details: {
      runId: run.id,
      destination: run.destination_name,
      key: run.file_key,
      volume: null,
      database: run.database_name,
      backupOf: source.id,
    },
  });
  return {
    run: await new RunReaders(db, actor.access).view(run),
    message: BACKUP_MESSAGES.restoreStarted,
    newService: { id: copy.id, name: copy.name },
  };
}
