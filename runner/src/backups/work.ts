import { BACKUP_TOOLS_IMAGE, NEARZERO_LABELS, PRIVATE_NETWORK } from "@nearzero/shared";
import type { CommandContext } from "../commands.ts";
import type { ContainerDetails, DockerClient } from "../docker/client.ts";
import { type DatabaseTarget, rolesFrom, rolesQueryStep, rolesStep } from "./database-steps.ts";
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
): Promise<DatabaseTarget & { details: ContainerDetails }> {
  let details: ContainerDetails;
  try {
    details = await docker.inspectContainer(params.container);
  } catch {
    throw new BackupStepError("The database container isn't on this server. Deploy it first.");
  }
  if (!details.State.Running) {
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

/**
 * Makes the roles of the live Postgres in a new one (spec 53.3), without passwords and unable to
 * sign in: a dump names the roles that own things or were granted something, and doesn't make
 * them. When the live one can't be asked, the load goes on without them.
 */
export async function bringRoles(
  helpers: HelperContext,
  target: DatabaseTarget,
  live: { container: string; user: string; password: string; port: number },
): Promise<void> {
  try {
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
    const roles = rolesFrom(listed?.stdout ?? "");
    if (roles.length > 0) await steps(helpers, [rolesStep(target, roles)]);
  } catch (error) {
    if (helpers.signal.aborted) throw error;
    helpers.out(
      "The live database's role names couldn't be read, so the backup is loaded without them.\n",
    );
  }
}
