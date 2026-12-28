import {
  BACKUP_TOOLS_IMAGE,
  NEARZERO_LABELS,
  PRIVATE_NETWORK,
  type RunnerDestination,
} from "@nearzero/shared";
import type { CommandContext } from "../commands.ts";
import type { ContainerDetails, DockerClient } from "../docker/client.ts";
import {
  archiveRolesStep,
  type BackupFormat,
  type DatabaseTarget,
  rcloneCopyStep,
  rolesFrom,
  rolesQueryStep,
  rolesStep,
  withScratch,
} from "./database-steps.ts";
import { namedRoles } from "./dump-roles.ts";
import { type HelperContext, type HelperStep, runHelper } from "./helpers.ts";
import { runSteps, type StepResult } from "./steps.ts";
import { freeBytes, freeSpaceStep } from "./volume-steps.ts";

/** What the handlers of backups, restores and restore tests share. */

/** A refusal the runner's error mapping reports with its own words. */
export class BackupStepError extends Error {
  /** The failed step's exit status, when a step failed. */
  readonly exitCode: number | null;
  constructor(message: string, exitCode: number | null = null) {
    super(message);
    this.name = "BackupStepError";
    this.exitCode = exitCode;
  }
}

export function toolsImage(requested: string): string {
  return process.env.NEARZERO_BACKUP_TOOLS_IMAGE || requested || BACKUP_TOOLS_IMAGE;
}

export function helperContext(
  context: CommandContext,
  runId: string,
  secrets: readonly string[],
): HelperContext {
  const stream = context.stream;
  return {
    docker: context.docker,
    runId,
    signal: context.signal,
    secrets,
    out: (text) => stream?.text(text),
  };
}

/** Runs the steps in order and answers their results; the first failure is thrown. */
export async function steps(
  helpers: HelperContext,
  list: HelperStep[],
): Promise<(StepResult | null)[]> {
  const outcome = await runSteps(
    list,
    (step, index) => runHelper(helpers, step, index),
    helpers.out,
  );
  if (outcome.failure) {
    throw new BackupStepError(outcome.failure.message, outcome.failure.exitCode);
  }
  return outcome.results;
}

/** The free bytes where the scratch volume lives, or null when `df` can't tell. */
export async function freeSpace(helpers: HelperContext, image: string, scratch: string) {
  const result = await runHelper(helpers, freeSpaceStep(image, scratch), 80).catch(() => null);
  return result?.exitCode === 0 ? freeBytes(result.stdout) : null;
}

/** The database container's image and how a helper reaches it. */
export async function databaseTarget(
  docker: DockerClient,
  params: Omit<DatabaseTarget, "image" | "network" | "host"> & { container: string },
  { stoppedToo = false }: { stoppedToo?: boolean } = {},
): Promise<DatabaseTarget & { details: ContainerDetails }> {
  let details: ContainerDetails;
  try {
    details = await docker.inspectContainer(params.container);
  } catch {
    throw new BackupStepError("The database container isn't on this server. Deploy it first.");
  }
  if (!details.State.Running && !stoppedToo) {
    throw new BackupStepError("The database isn't running. Deploy or start it, then try again.");
  }
  if (details.Config.Labels?.[NEARZERO_LABELS.component]) {
    throw new BackupStepError(
      "That container is part of Nearzero itself, so the runner won't back it up or restore into it.",
    );
  }
  const networks = Object.keys(details.NetworkSettings.Networks ?? {});
  const network = networks.includes(PRIVATE_NETWORK) ? PRIVATE_NETWORK : networks[0];
  if (!network) throw new BackupStepError("The database container isn't on any network.");
  return {
    kind: params.kind,
    image: details.Image,
    network,
    host: details.Name.replace(/^\//, ""),
    port: params.port,
    database: params.database,
    user: params.user,
    password: params.password,
    rootPassword: params.rootPassword,
    details,
  };
}

/** A Postgres backup about to be loaded into a new database, and what its check printed. */
export interface RolesBackup {
  toolsImage: string;
  scratch: string;
  destination: RunnerDestination;
  key: string;
  format: BackupFormat;
  checked: string;
}

/**
 * Makes the roles a Postgres backup names in the new database it is loaded into (spec 53.3),
 * without passwords and unable to sign in: a dump gives things to the roles that own them and
 * doesn't make them. The names come from the backup itself, so the load never depends on the live
 * database; the live one's other roles come along when it can be asked.
 */
export async function bringRoles(
  helpers: HelperContext,
  target: DatabaseTarget,
  backup: RolesBackup,
  live: { container: string; user: string; password: string; port: number } | null,
): Promise<void> {
  /** One part of it; what can't be done is said, and the load goes on without it. */
  const attempt = async (work: () => Promise<string[]>, without: string) => {
    try {
      return await work();
    } catch (error) {
      if (helpers.signal.aborted) throw error;
      helpers.out(`${without}\n`);
      return [];
    }
  };
  const named = await attempt(async () => {
    if (backup.format !== "pgdump") return namedRoles(backup.checked);
    const [, read] = await steps(
      helpers,
      withScratch(
        [
          rcloneCopyStep(backup.toolsImage),
          archiveRolesStep(target, backup.destination, backup.key),
        ],
        backup.scratch,
      ),
    );
    return namedRoles(read?.stdout ?? "");
  }, "The role names in the backup couldn't be read.");
  const others = live
    ? await attempt(async () => {
        const source = await databaseTarget(helpers.docker, {
          kind: "postgres",
          container: live.container,
          port: live.port,
          user: live.user,
          password: live.password,
          rootPassword: null,
          database: "postgres",
        });
        const [listed] = await steps(helpers, [rolesQueryStep(source)]);
        return rolesFrom(listed?.stdout ?? "");
      }, "The live database's role names couldn't be read, so only the roles the backup names are made.")
    : [];
  const roles = [...new Set([...named, ...others])];
  if (roles.length === 0) return;
  await attempt(async () => {
    await steps(helpers, [rolesStep(target, roles)]);
    return [];
  }, "The roles couldn't be made in the new database, so the backup is loaded without them.");
}
