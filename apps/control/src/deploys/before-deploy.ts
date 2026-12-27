import {
  BEFORE_COMMAND_LABEL,
  BEFORE_DEPLOY_LABEL,
  type CommandParams,
  NOT_A_SERVICE_LABELS,
  OutputCleaner,
  PRIVATE_NETWORK,
} from "@nearzero/shared";
import {
  Cancelled,
  type ContainerInfo,
  type ContainerSummary,
  reasonOf,
  type ServerOps,
} from "../service-runtime/server-ops.ts";
import type { DeployLog } from "./log.ts";

/**
 * An application's "Command before going live" (spec 54), such as `npm run migrate`: it runs once
 * per deploy in a container of its own made from the new version's image, with the variables,
 * volumes and files that version gets, before the running version is stopped or traffic moves. It
 * must exit with code 0; anything else fails the deploy with the old version still serving.
 *
 * Its container isn't the service: nothing routes to it, it publishes no port and has no name on
 * the network, and the service's labels its image would hand on are blanked (as a backup's
 * helper's are), so the logs, the terminal and the health watch never take it for the app.
 */

/** How long a command may run, how often its end is looked for, and how long a server may be away. */
export const beforeDeploy = {
  limitMs: 30 * 60_000,
  pollMs: 1_000,
  unreachableMs: 2 * 60_000,
};

export interface BeforeDeployRun {
  command: string;
  serviceId: string;
  /** The new version's container name; the command's own is made from it. */
  containerName: string;
  image: string;
  /** What built the image, as the deployment records it: it decides how a command is started. */
  builder: string;
  env: Record<string, string>;
  mounts: NonNullable<CommandParams<"container.create">["mounts"]>;
  files: NonNullable<CommandParams<"container.create">["files"]>;
  /** Values that never reach the log: the service's variables. */
  secrets: Iterable<string>;
}

/** Why a command didn't end well, in the deploy's words. */
export class BeforeDeployFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BeforeDeployFailure";
  }
}

/**
 * How a command is started in an image, so what the app's builder installed is found:
 * - Heroku and Paketo images keep their PATH and settings in layers that only their launcher
 *   puts in place.
 * - Nixpacks installs its programs in a profile that a login shell reads.
 * - Every other image has them in its own PATH.
 */
export function commandStart(
  builder: string,
  command: string,
): { entrypoint: string[]; command: string[] } {
  if (builder === "heroku" || builder === "paketo") {
    return { entrypoint: ["/cnb/lifecycle/launcher"], command: ["--", "/bin/sh", "-c", command] };
  }
  if (builder === "nixpacks") {
    // A publish directory is served by an image without bash, so sh is what it falls back to.
    return {
      entrypoint: ["/bin/sh", "-c"],
      command: [
        'if [ -x /bin/bash ]; then exec /bin/bash -l -c "$0"; else exec /bin/sh -c "$0"; fi',
        command,
      ],
    };
  }
  return { entrypoint: ["/bin/sh", "-c"], command: [command] };
}

/** What a command's exit says, and what usually causes it. */
export function exitReason(info: Pick<ContainerInfo, "exitCode" | "oomKilled">): string {
  const what = `The ${BEFORE_COMMAND_LABEL.toLowerCase()}`;
  if (info.oomKilled) return `${what} ran out of memory and was stopped.`;
  if (info.exitCode === 127) {
    return `${what} exited with code 127: the program it names isn't in this version's image.`;
  }
  if (info.exitCode === 126) {
    return `${what} exited with code 126: the program it names can't be run.`;
  }
  return `${what} exited with code ${info.exitCode}.`;
}

/** Containers of earlier runs of this service's command still on the server. */
async function earlierRuns(ops: ServerOps, serviceId: string): Promise<ContainerSummary[]> {
  return (await ops.command("container.list", {
    all: true,
    labels: [`${BEFORE_DEPLOY_LABEL}=${serviceId}`],
  })) as ContainerSummary[];
}

/** Stops and removes every container of a service's command, as its teardown does. */
export async function removeBeforeDeploy(ops: ServerOps, serviceId: string): Promise<void> {
  for (const item of await earlierRuns(ops, serviceId)) await ops.stopAndRemove(item.id, 10);
}

/**
 * Before every deploy of an application, whether it runs a command or not: removes what earlier
 * deploys' commands left on the server. One that still runs, because Nearzero restarted
 * meanwhile, is never cut off halfway: the deploy waits for it. Cancelling the deploy stops it.
 */
export async function clearBeforeDeploy(
  ops: ServerOps,
  log: DeployLog,
  serviceId: string,
): Promise<void> {
  try {
    for (const item of await earlierRuns(ops, serviceId)) {
      if (item.state !== "running") continue;
      log.line(
        `The ${BEFORE_COMMAND_LABEL.toLowerCase()} is still running from before Nearzero restarted. Waiting for it.`,
      );
      await ended(ops, item.id, Date.now() + beforeDeploy.limitMs);
    }
  } catch (error) {
    if (error instanceof Cancelled) {
      await removeBeforeDeploy(ops.uncancellable(), serviceId).catch(() => {});
    }
    throw error;
  }
  await removeBeforeDeploy(ops, serviceId);
}

/**
 * Waits until a container isn't running any more and answers how it ended; null when it is gone,
 * "timeout" at the limit. A server that is away for a moment isn't a failure: the command runs on
 * there.
 */
async function ended(
  ops: ServerOps,
  id: string,
  until: number,
): Promise<ContainerInfo | null | "timeout"> {
  let away: number | null = null;
  for (;;) {
    ops.checkCancelled();
    try {
      const info = await ops.inspect(id);
      if (!info || (!info.running && info.state !== "created")) return info;
      away = null;
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      away ??= Date.now();
      if (Date.now() - away > beforeDeploy.unreachableMs) throw error;
    }
    if (Date.now() >= until) return "timeout";
    await Bun.sleep(beforeDeploy.pollMs);
  }
}

/**
 * Runs the command and returns once it exited with code 0. Throws {@link BeforeDeployFailure} with
 * the reason otherwise, or Cancelled. Its container is always removed; {@link clearBeforeDeploy}
 * has removed earlier ones.
 */
export async function runBeforeDeploy(
  ops: ServerOps,
  log: DeployLog,
  run: BeforeDeployRun,
): Promise<void> {
  const what = `The ${BEFORE_COMMAND_LABEL.toLowerCase()}`;
  const secrets = [...run.secrets];
  const cleaner = new OutputCleaner(secrets);
  log.line(`Running the ${BEFORE_COMMAND_LABEL.toLowerCase()}: ${cleaner.once(run.command)}`);
  const begun = Date.now();
  const until = begun + beforeDeploy.limitMs;
  // Whatever happens, its container goes, also when the deploy is cancelled meanwhile: it is made
  // whatever a cancel says, so there is never one on the way that the end below doesn't find.
  const always = ops.uncancellable();
  let id: string;
  try {
    try {
      const created = (await always.command("container.create", {
        name: `${run.containerName}-before`,
        image: run.image,
        env: run.env,
        labels: { ...NOT_A_SERVICE_LABELS, [BEFORE_DEPLOY_LABEL]: run.serviceId },
        network: PRIVATE_NETWORK,
        restartPolicy: "no",
        mounts: run.mounts,
        files: run.files,
        ...commandStart(run.builder, run.command),
      })) as { id: string };
      id = created.id;
      await ops.command("container.start", { id }, 120_000);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      const reason = reasonOf(error);
      throw new BeforeDeployFailure(
        /\/bin\/sh|\/cnb\/lifecycle\/launcher|executable file not found/i.test(reason)
          ? `${what} couldn't start: this version's image has no shell to run it with.`
          : `${what} couldn't start: ${reason}`,
      );
    }
    let printed = false;
    let followed = true;
    const show = (text: string) => {
      if (text === "") return;
      printed = true;
      log.output(text);
    };
    try {
      await ops.stream(
        "container.logs",
        { id, follow: true, tail: "all", timestamps: false },
        (text) => show(cleaner.push(text)),
        beforeDeploy.limitMs,
      );
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      // Its output couldn't be followed to the end; how it ended is read below all the same.
      followed = false;
    }
    show(cleaner.end());
    const info = await ended(ops, id, until);
    if (info === "timeout") {
      throw new BeforeDeployFailure(
        `${what} was still running after ${Math.round(beforeDeploy.limitMs / 60_000)} minutes, so it was stopped.`,
      );
    }
    if (!info) throw new BeforeDeployFailure(`${what} didn't finish: its container is gone.`);
    if (!followed) log.line("Part of the command's output couldn't be read.");
    if (info.exitCode !== 0 || info.oomKilled) {
      if (!printed) log.line("It printed nothing.");
      throw new BeforeDeployFailure(exitReason(info));
    }
    const seconds = Math.max(1, Math.round((Date.now() - begun) / 1000));
    log.line(
      `${what} finished in ${seconds < 120 ? `${seconds} ${seconds === 1 ? "second" : "seconds"}` : `${Math.round(seconds / 60)} minutes`}.`,
    );
  } finally {
    await removeBeforeDeploy(always, run.serviceId).catch(() => {});
  }
}
