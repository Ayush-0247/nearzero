import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ParsedCommandParams, serverAccessRefusal } from "@nearzero/shared";
import {
  checkStack,
  clashing,
  envFilesProblem,
  readModel,
  type StackPlaces,
  swappable,
  writeModel,
} from "../access/compose.ts";
import { ComposeFileError, plainComposeFiles } from "../access/compose-files.ts";
import { type FolderMount, mountsInside, type Place, startProblem } from "../access/ours.ts";
import type { CommandContext } from "../commands.ts";
import type { CommandResult } from "../exec/command.ts";
import { isInside, resolvePath } from "../sources/links.ts";
import { checkBindPath } from "./folder.ts";

/**
 * A stack's deploy on a server that only lets Nearzero manage apps (spec 65.4).
 *
 * What Docker Compose reads while it works the file out and builds comes from the runner's private
 * copy of the stack's files, which no container can write to: the repository's checkout, or an
 * empty folder with the variables for a pasted file. Compose works the file out twice, the first
 * time without opening the env files it names, so those are checked before anything reads them.
 * Then the whole stack is judged, its paths are written the way the Docker Engine finds them, and
 * Compose pulls, builds and starts that very file.
 */

type Params = ParsedCommandParams<"compose.deploy">;

export interface CheckedDeploy {
  /** Docker Compose on the one file that was checked, up to its subcommand. */
  argv: string[];
  directory: string;
  volumes: string[];
  /**
   * Right before `up`: stops this stack's old containers that don't go with the new ones' folders,
   * keeps them stopped until `remove`, then looks at those folders once more. A problem starts
   * them again. `touched` when it stopped any.
   */
  beforeUp(): Promise<{ problem: string | null; touched: boolean }>;
  /** Takes the working files away: they hold the stack's variables. */
  remove(): Promise<void>;
}

/** `refused` is the whole message; `result` is Compose's own refusal of the file. */
export type DeployCheck =
  | { refused: string }
  | { result: CommandResult }
  | { deploy: CheckedDeploy };

const REPOSITORY = "repo";

export async function checkDeploy(
  params: Params,
  context: CommandContext,
  stack: { folder: string; engineFolder: string },
  compose: (argv: string[], directory: string) => Promise<CommandResult>,
): Promise<DeployCheck> {
  const work = join(context.workDirectory, "checked", params.project);
  const remove = () => rm(work, { recursive: true, force: true });
  await remove();
  await mkdir(work, { recursive: true, mode: 0o700 });
  let kept = false;
  try {
    const answer = await check(params, context, stack, compose, work, remove);
    kept = "deploy" in answer;
    return answer;
  } catch (error) {
    if (error instanceof ComposeFileError) return { refused: error.message };
    throw error;
  } finally {
    if (!kept) await remove();
  }
}

async function check(
  params: Params,
  context: CommandContext,
  stack: { folder: string; engineFolder: string },
  compose: (argv: string[], directory: string) => Promise<CommandResult>,
  work: string,
  remove: () => Promise<void>,
): Promise<DeployCheck> {
  const place: Place = {
    docker: context.docker,
    workDirectory: context.workDirectory,
    containerized: context.containerized,
  };
  const refuse = (what: string) => ({ refused: serverAccessRefusal(what, context.containerized) });

  const repository =
    params.directory === REPOSITORY || params.directory.startsWith(`${REPOSITORY}/`);
  if (!repository && params.directory !== "") {
    return refuse(`start a stack from its folder ${params.directory}`);
  }
  const files = repository
    ? join(context.workDirectory, "apps", params.project, "source")
    : join(work, "project");
  if (!repository) await mkdir(files, { mode: 0o700 });
  const root = await realpath(files).catch(() => null);
  if (!root) return { refused: "The stack's code isn't on the server any more. Deploy it again." };
  const relative = repository ? params.directory.slice(REPOSITORY.length + 1) : "";
  const directory = join(root, relative);
  /** Compose opens these itself, so each has to be one of the stack's own files. */
  const own = async (path: string) => {
    const real = await resolvePath(path);
    return real !== null && isInside(root, real);
  };
  if (!(await own(directory))) return refuse(`start a stack from ${params.directory}`);
  if (params.writeDotEnv && !repository) {
    await writeFile(join(directory, ".env"), params.envFile, { mode: 0o600 });
  }

  const envFiles: string[] = [];
  for (const extra of params.extraEnvFiles) {
    const path = join(directory, extra);
    if (!(await own(path))) return refuse(`read ${extra}, a file outside the stack's own`);
    envFiles.push(path);
  }
  const variables = join(work, "env");
  await writeFile(variables, params.envFile, { mode: 0o600 });
  envFiles.push(variables);

  const command = (composeFiles: readonly string[], variableFiles = envFiles) => [
    "docker",
    "compose",
    "--ansi",
    "never",
    "--project-name",
    params.project,
    "--project-directory",
    directory,
    ...composeFiles.flatMap((file) => ["--file", file]),
    ...variableFiles.flatMap((file) => ["--env-file", file]),
  ];
  const workedOut = async (composeFiles: string[], to: string, flags: string[]) => {
    const output = join(work, to);
    const result = await compose(
      [...command(composeFiles), "config", ...flags, "--format", "json", "--output", output],
      directory,
    );
    if (result.exitCode !== 0) return { result };
    return { model: readModel(await readFile(output, "utf8")), output };
  };

  const given: string[] = [];
  const texts = await plainComposeFiles(
    params.files.map((file) => file.content),
    root,
    relative,
  );
  for (const [index, text] of texts.entries()) {
    const path = join(work, `given-${index}.yml`);
    await writeFile(path, text, { mode: 0o600 });
    given.push(path);
  }
  const first = await workedOut(given, "first.json", ["--no-env-resolution"]);
  if (!first.model) {
    return /unknown flag: --no-env-resolution/.test(first.result.output)
      ? {
          refused:
            "Docker Compose on this server is too old to check a stack before it runs. Update Docker on the server, then deploy again.",
        }
      : { result: first.result };
  }
  const places: StackPlaces = {
    root,
    directory,
    prefix: repository ? REPOSITORY : "",
    engineFolder: stack.engineFolder,
  };
  const early = await envFilesProblem(first.model, places);
  if (early) return refuse(early);

  const second = await workedOut([first.output], "second.json", []);
  if (!second.model) return { result: second.result };
  const checked = await checkStack(second.model, places, place);
  if (checked.problem) return refuse(checked.problem);
  const swap = swappable(checked.binds);
  if (swap) {
    return refuse(
      `mount ./${swap.path}, which ${swap.by} could swap for a link to the server's files (it can write the folder around it)`,
    );
  }
  const services = new Set(Object.keys((second.model.services ?? {}) as object));
  /** This stack's containers that `up` takes away, and any that would stay beside the new ones. */
  const old = async (): Promise<{ mine: FolderMount[]; other: FolderMount | undefined }> => {
    const found = clashing(
      checked.binds,
      await mountsInside(context.docker, stack.engineFolder),
      stack.engineFolder,
    );
    const goes = (mount: FolderMount) =>
      mount.project === params.project &&
      (params.removeOrphans || (mount.service !== null && services.has(mount.service)));
    return { mine: found.filter(goes), other: found.find((mount) => !goes(mount)) };
  };
  const folders = async (): Promise<string | null> => {
    const { other } = await old();
    if (other) {
      return serverAccessRefusal(
        `start this stack beside ${other.container}, which shares its folders in a way that one could swap for the server's files`,
        context.containerized,
      );
    }
    for (const bind of checked.binds) {
      const problem = await checkBindPath(stack.folder, bind.path);
      if (problem) return problem;
    }
    return null;
  };
  const problem = await folders();
  if (problem) return { refused: problem };

  let letGo = () => {};
  const final = join(work, "stack.json");
  await writeFile(final, writeModel(second.model), { mode: 0o600 });
  // Every variable is in the file by now, and some would steer Compose or what it starts.
  const none = join(work, "none");
  await writeFile(none, "", { mode: 0o600 });
  return {
    deploy: {
      argv: command([final], [none]),
      directory,
      volumes: checked.volumes,
      beforeUp: async () => {
        const { mine } = await old();
        const running = [...new Set(mine.filter((item) => item.running).map((item) => item.id))];
        for (const id of running) await context.docker.stopContainer(id);
        letGo = context.docker.holdStopped(
          mine.map((item) => ({ id: item.id, name: item.container })),
        );
        const again = (await old()).mine.find((item) => item.running);
        const problem = again
          ? `${again.container} started again while the new version was about to. Deploy it once more.`
          : await folders();
        if (problem === null) return { problem, touched: running.length > 0 };
        letGo();
        for (const id of running) {
          if ((await startProblem(id, context)) !== null) continue;
          await context.docker.startContainer(id).catch(() => {});
        }
        return { problem, touched: false };
      },
      remove: async () => {
        letGo();
        await remove();
      },
    },
  };
}
