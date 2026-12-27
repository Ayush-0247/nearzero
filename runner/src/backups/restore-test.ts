import { readFile } from "node:fs/promises";
import {
  type DatabaseBackupKind,
  formatBytes,
  NEARZERO_LABELS,
  NOT_A_SERVICE_LABELS,
  type ParsedCommandParams,
  RESTORE_TEST_LABEL,
  type RestoreTestAnswer,
} from "@nearzero/shared";
import type { CommandContext } from "../commands.ts";
import type { DockerClient } from "../docker/client.ts";
import { demuxDockerStream } from "../docker/demux.ts";
import { parseMemory } from "../metrics.ts";
import {
  type BackupFormat,
  checkedFormat,
  checkStep,
  countedItems,
  countStep,
  type DatabaseTarget,
  databaseSecrets,
  libsqlExchangeStep,
  loadStep,
  measured,
  rcloneCopyStep,
  unpackFromBucketStep,
  withScratch,
} from "./database-steps.ts";
import {
  BACKUP_RUN_LABEL,
  createScratch,
  ensureImage,
  type HelperContext,
  type HelperStep,
  removeScratch,
  runHelper,
  SCRATCH_PATH,
  scratchVolumeName,
} from "./helpers.ts";
import { listObjects, loadLibsqlDump } from "./libsql.ts";
import { destinationSecrets, downloadStep, remoteStatStep, statSize } from "./rclone.ts";
import {
  BackupStepError,
  bringRoles,
  freeSpace,
  helperContext,
  steps,
  toolsImage,
} from "./work.ts";

/**
 * Restore tests (spec 53.2): whether a backup can be read and loaded, found out without touching
 * the live database. A database's backup is loaded into a second one, started for the test from
 * the same image on a network and a volume of its own with no published port; a volume's archive
 * is read to its end. Everything a test made is removed, whatever happened.
 *
 * A test gives way to the server's real work: its database has little memory and a small share of
 * the processor, is the first thing the system stops when memory runs out, and isn't started at
 * all without room to spare. Only the backup's own fault is a failure; anything else, a full disk
 * or a database that didn't start, is "not tested" with the reason.
 */

const MB = 1024 * 1024;
/** Free disk a database test needs: this many times what the dump unpacks to, and 1 GB. */
const DISK_TIMES = 3;
/** A 0.1.x Postgres archive is compressed inside, so its database is far bigger than the file. */
const DISK_TIMES_COMPRESSED = 12;
const DISK_EXTRA = 1024 * MB;
/** Memory left to the server beyond what the test's database may use. */
const MEMORY_SPARE = 256 * MB;
/** A disk this full after a failed load is why it failed. */
const DISK_FULL = 256 * MB;
/** A libSQL dump is loaded through the runner's own memory, which a test keeps small. */
const LIBSQL_TEST_MAX = 128 * MB;
const START_MS = 5 * 60_000;

/** The test couldn't be made: says nothing about the backup. */
class NotTested extends Error {}
/** The backup can't be restored. */
class Failed extends Error {}

const GONE = "The backup file was deleted from the bucket before it could be tested.";

function testName(runId: string): string {
  return `nearzero-restore-test-${runId}`;
}

function testLabels(runId: string): Record<string, string> {
  return { [NEARZERO_LABELS.managed]: "true", [RESTORE_TEST_LABEL]: runId };
}

/** Turns how the work ended into the command's answer. */
async function answerOf(
  helpers: HelperContext,
  work: () => Promise<RestoreTestAnswer>,
): Promise<RestoreTestAnswer> {
  try {
    return await work();
  } catch (error) {
    if (helpers.signal.aborted) throw error;
    return {
      result: error instanceof Failed ? "failed" : "not-tested",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The file's size in the bucket, or null when it isn't there. */
async function fileSize(
  helpers: HelperContext,
  image: string,
  destination: ParsedCommandParams<"restore.test-volume">["destination"],
  key: string,
): Promise<number | null> {
  const stat = await runHelper(helpers, remoteStatStep(image, destination, key), 70);
  // 3 and 4: rclone found no such folder or file.
  if (stat.exitCode === 3 || stat.exitCode === 4) return null;
  if (stat.exitCode !== 0) {
    throw new NotTested(
      `The bucket couldn't be read (rclone exit code ${stat.exitCode ?? "none"}).`,
    );
  }
  return statSize(stat.stdout);
}

interface WholeFile {
  bytes: number;
  unpackedBytes: number;
  files: number | null;
  format: BackupFormat | null;
}

/** Reads the file once, whole, as a restore does, and measures what it unpacks to. */
async function readWhole(
  helpers: HelperContext,
  image: string,
  kind: DatabaseBackupKind | "volume",
  destination: ParsedCommandParams<"restore.test-volume">["destination"],
  key: string,
): Promise<WholeFile> {
  const bytes = await fileSize(helpers, image, destination, key);
  if (bytes === null) throw new NotTested(GONE);
  if (bytes === 0) throw new Failed("The backup file is empty.");
  for (let attempt = 1; ; attempt++) {
    try {
      const [checked] = await steps(helpers, [checkStep(image, kind, destination, key, true)]);
      const size = measured(checked?.stdout ?? "");
      if (!size) throw new NotTested("The size of the unpacked backup couldn't be read.");
      return {
        bytes,
        unpackedBytes: size.bytes,
        files: size.files,
        format: checkedFormat(checked?.stdout ?? ""),
      };
    } catch (error) {
      if (helpers.signal.aborted || !(error instanceof BackupStepError)) throw error;
      if (error.exitCode === 11) {
        throw new Failed("The backup file is damaged: it can't be unpacked to its end.");
      }
      if (error.exitCode !== 12) throw error;
      // Keep N may have deleted it meanwhile; otherwise a bad moment gets a second try.
      if ((await fileSize(helpers, image, destination, key)) === null) throw new NotTested(GONE);
      if (attempt === 2) {
        throw new Failed("The backup file couldn't be read from the bucket to its end.");
      }
    }
  }
}

export async function testVolume(
  params: ParsedCommandParams<"restore.test-volume">,
  context: CommandContext,
): Promise<RestoreTestAnswer> {
  const image = toolsImage(params.toolsImage);
  const helpers = helperContext(context, params.runId, destinationSecrets(params.destination));
  return answerOf(helpers, async () => {
    const file = await readWhole(helpers, image, "volume", params.destination, params.key);
    return {
      result: "passed",
      bytes: file.bytes,
      unpackedBytes: file.unpackedBytes,
      items: file.files,
    };
  });
}

/** Whether the server has room for the test's database (spec 53.2); throws when it doesn't. */
async function requireRoom(
  helpers: HelperContext,
  image: string,
  scratch: string,
  file: WholeFile,
  memoryBytes: number,
): Promise<void> {
  const times = file.format === "pgdump" ? DISK_TIMES_COMPRESSED : DISK_TIMES;
  const disk = file.unpackedBytes * times + DISK_EXTRA;
  const free = await freeSpace(helpers, image, scratch);
  if (free === null) throw new NotTested("The server's free disk couldn't be read.");
  if (free < disk) {
    throw new NotTested(
      `Testing this backup needs ${formatBytes(disk)} of free disk on the server, and ${formatBytes(free)} is free.`,
    );
  }
  const memory = parseMemory(await readFile("/proc/meminfo", "utf8").catch(() => ""));
  if (!memory) throw new NotTested("The server's free memory couldn't be read.");
  const needed = memoryBytes + MEMORY_SPARE;
  if (memory.available < needed) {
    throw new NotTested(
      `Testing this backup needs ${formatBytes(needed)} of free memory on the server, and ${formatBytes(memory.available)} is free.`,
    );
  }
}

/** Runs a command in the test's database and answers its exit status and output. */
async function ask(
  docker: DockerClient,
  id: string,
  command: string[],
  env: Record<string, string>,
): Promise<{ exitCode: number | null; output: string }> {
  const execId = await docker.createExec(id, { command, tty: false, env });
  const connection = await docker.startExec(execId, false);
  const timer = setTimeout(() => connection.close(), 10_000);
  const decoder = new TextDecoder();
  let output = "";
  try {
    for await (const chunk of demuxDockerStream(connection.output)) {
      output = (output + decoder.decode(chunk, { stream: true })).slice(-8_192);
    }
  } finally {
    clearTimeout(timer);
    connection.close();
  }
  return { exitCode: (await docker.inspectExec(execId)).ExitCode, output };
}

/** libSQL has no client in its image: any answer over HTTP means it is up. */
async function libsqlAnswers(
  helpers: HelperContext,
  image: string,
  target: DatabaseTarget,
  scratch: string,
): Promise<boolean> {
  const step: HelperStep = libsqlExchangeStep(image, target, {
    title: "Asking libSQL",
    method: "GET",
    path: "/health",
    answerFile: `${SCRATCH_PATH}/health`,
  });
  const quiet = { ...helpers, out: () => {} };
  const [ready] = withScratch([step], scratch);
  const result = await runHelper(quiet, { ...(ready as HelperStep), timeoutMs: 15_000 }, 60);
  // 22: it answered with something other than 200, which is an answer too.
  return result.exitCode === 0 || result.exitCode === 22;
}

async function waitUntilReady(
  helpers: HelperContext,
  id: string,
  params: ParsedCommandParams<"restore.test-database">,
  answers: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + START_MS;
  for (;;) {
    if (helpers.signal.aborted) throw new Error("The test was stopped.");
    const details = await helpers.docker.findContainer(id);
    if (!details?.State.Running) {
      throw new NotTested(
        `The test's database didn't start (exit code ${details?.State.ExitCode ?? "none"}). The log shows what it said.`,
      );
    }
    const ready = params.ready
      ? await ask(helpers.docker, id, params.ready.command, params.ready.env)
          .then((result) => result.exitCode === 0)
          .catch(() => false)
      : await answers().catch(() => false);
    if (ready) return;
    if (Date.now() > deadline) {
      throw new NotTested("The test's database didn't answer within 5 minutes.");
    }
    await Bun.sleep(1_000);
  }
}

/** The last lines the test's database printed, into the run's log. */
async function showOutput(helpers: HelperContext, id: string): Promise<void> {
  try {
    const decoder = new TextDecoder();
    let text = "";
    const output = await helpers.docker.logs(id, {
      follow: false,
      tail: 20,
      timestamps: false,
      signal: AbortSignal.timeout(10_000),
    });
    for await (const chunk of output) text += decoder.decode(chunk, { stream: true });
    for (const secret of helpers.secrets) {
      if (secret.length >= 4) text = text.replaceAll(secret, "[redacted]");
    }
    if (text.trim()) helpers.out(`${text.trimEnd()}\n`);
  } catch {
    // Nothing to show.
  }
}

/** Why a load stopped, when it wasn't the backup's fault: memory, a full disk, a dead database. */
async function notItsFault(
  helpers: HelperContext,
  image: string,
  id: string,
  scratch: string,
  memoryBytes: number,
): Promise<string | null> {
  const details = await helpers.docker.findContainer(id).catch(() => null);
  const outOfMemory = `The test's database ran out of the ${formatBytes(memoryBytes)} of memory it may use.`;
  if (details?.State.OOMKilled) return outOfMemory;
  if (!details?.State.Running) {
    return "The test's database stopped while the backup was loading. The log shows what it said.";
  }
  // One of its processes may have been stopped while the database itself went on.
  const events = await ask(
    helpers.docker,
    id,
    [
      "sh",
      "-c",
      "cat /sys/fs/cgroup/memory.events /sys/fs/cgroup/memory/memory.oom_control 2>/dev/null",
    ],
    {},
  ).catch(() => null);
  if (/^oom_kill [1-9]/m.test(events?.output ?? "")) return outOfMemory;
  const free = await freeSpace(helpers, image, scratch);
  if (free !== null && free < DISK_FULL) {
    return "The server's disk filled up while the backup was loading.";
  }
  return null;
}

/**
 * The second database's container. Pure, so its rules are tested: on the test's own network
 * without a published port, small, first to go when memory runs out, and never taken for the
 * live service although it runs the service's own image.
 */
export function testContainerConfig(
  runId: string,
  image: string,
  params: Pick<ParsedCommandParams<"restore.test-database">, "env" | "mountPath" | "memoryBytes">,
): Record<string, unknown> {
  const name = testName(runId);
  return {
    Image: image,
    Env: Object.entries(params.env).map(([key, value]) => `${key}=${value}`),
    Labels: { ...NOT_A_SERVICE_LABELS, ...testLabels(runId) },
    Healthcheck: { Test: ["NONE"] },
    HostConfig: {
      NetworkMode: name,
      Mounts: [{ Type: "volume", Source: name, Target: params.mountPath }],
      // No swap beside it: a test never slows the server down by swapping.
      Memory: params.memoryBytes,
      MemorySwap: params.memoryBytes,
      CpuShares: 256,
      OomScoreAdj: 1000,
      RestartPolicy: { Name: "no" },
      LogConfig: { Type: "json-file", Config: { "max-size": "5m", "max-file": "1" } },
    },
  };
}

export async function testDatabase(
  params: ParsedCommandParams<"restore.test-database">,
  context: CommandContext,
): Promise<RestoreTestAnswer> {
  const { docker } = context;
  const image = toolsImage(params.toolsImage);
  const name = testName(params.runId);
  const target: DatabaseTarget = {
    kind: params.kind,
    image: params.image,
    network: name,
    host: name,
    port: params.port,
    database: params.database,
    user: params.user,
    password: params.password,
    rootPassword: params.rootPassword,
  };
  const helpers = helperContext(context, params.runId, [
    ...databaseSecrets(target),
    ...destinationSecrets(params.destination),
    ...(params.rolesFrom ? [params.rolesFrom.password] : []),
  ]);
  return answerOf(helpers, async () => {
    const labels = testLabels(params.runId);
    const scratch = scratchVolumeName(params.runId);
    let id: string | null = null;
    try {
      await createScratch(docker, params.runId, labels);
      const file = await readWhole(helpers, image, params.kind, params.destination, params.key);
      const format = file.format;
      if (!format) throw new NotTested("The backup file's format couldn't be told.");
      if (params.kind === "libsql" && format !== "tar" && file.unpackedBytes > LIBSQL_TEST_MAX) {
        throw new NotTested(
          `libSQL backups over ${formatBytes(LIBSQL_TEST_MAX)} unpacked aren't tested yet.`,
        );
      }
      if (
        (format === "tar" && params.kind !== "libsql") ||
        (format === "pgdump" && params.kind !== "postgres")
      ) {
        throw new Failed("The backup file isn't a dump this database can load.");
      }
      await requireRoom(helpers, image, scratch, file, params.memoryBytes);

      const live = params.container ? await docker.findContainer(params.container) : null;
      if (live) target.image = live.Image;
      else await ensureImage(docker, params.image, helpers.out, helpers.signal);
      await docker.createNetwork(name, labels);
      await docker.createVolume(name, labels);
      if (format === "tar") {
        await steps(helpers, [unpackFromBucketStep(image, name, params.destination, params.key)]);
      }
      helpers.out("→ Starting a second database for the test\n");
      id = await docker.createContainer(
        name,
        testContainerConfig(params.runId, target.image, params),
      );
      await docker.startContainer(id);
      await waitUntilReady(helpers, id, params, () =>
        libsqlAnswers(helpers, image, target, scratch),
      );
      helpers.out("✓ Starting a second database for the test\n");
      if (params.rolesFrom && params.kind === "postgres") {
        await bringRoles(helpers, target, params.rolesFrom);
      }
      let items: number | null = null;
      if (format !== "tar") {
        await load(helpers, image, target, params, format, scratch);
        items =
          params.kind === "libsql"
            ? (await listObjects(helpers, image, target, scratch, 9)).filter(
                (item) => item.type === "table",
              ).length
            : countedItems((await steps(helpers, [countStep(target)]))[0]?.stdout ?? "");
      }
      return {
        result: "passed",
        bytes: file.bytes,
        unpackedBytes: file.unpackedBytes,
        items,
      };
    } catch (error) {
      if (helpers.signal.aborted || error instanceof Failed) throw error;
      if (id) {
        await showOutput(helpers, id);
        if (error instanceof LoadStopped) {
          const reason = await notItsFault(helpers, image, id, scratch, params.memoryBytes);
          throw reason ? new NotTested(reason) : new Failed(error.message);
        }
      }
      throw error;
    } finally {
      await removeTest(docker, params.runId, helpers.out);
    }
  });
}

/** The load itself stopped: the backup's fault, unless the test's database died under it. */
class LoadStopped extends Error {}

async function load(
  helpers: HelperContext,
  image: string,
  target: DatabaseTarget,
  params: ParsedCommandParams<"restore.test-database">,
  format: Exclude<BackupFormat, "tar">,
  scratch: string,
): Promise<void> {
  try {
    if (params.kind === "libsql") {
      await steps(
        helpers,
        withScratch(
          [
            downloadStep(image, params.destination, scratch, params.key, "dump.sql.gz"),
            {
              title: "Decompressing the backup",
              image,
              argv: ["gzip", "-d", "-f", `${SCRATCH_PATH}/dump.sql.gz`],
              mounts: [{ source: "", target: SCRATCH_PATH }],
            },
          ],
          scratch,
        ),
      );
      await loadLibsqlDump(helpers, image, target, scratch);
      return;
    }
    await steps(
      helpers,
      withScratch(
        [
          rcloneCopyStep(image),
          loadStep(target, params.destination, params.key, format, params.sourceDatabase, {
            keepUsers: true,
          }),
        ],
        scratch,
      ),
    );
  } catch (error) {
    if (helpers.signal.aborted) throw error;
    // It was read whole a moment ago: deleted since, or the bucket had a bad moment.
    if (error instanceof BackupStepError && error.exitCode === 12) {
      const size = await fileSize(helpers, image, params.destination, params.key);
      throw new NotTested(
        size === null ? GONE : "Reading the backup from the bucket stopped before its end.",
      );
    }
    // libSQL answers a load with its error, which isn't in the database's own output.
    if (params.kind === "libsql" && error instanceof Error && !(error instanceof BackupStepError)) {
      helpers.out(`${error.message}\n`);
    }
    throw new LoadStopped(
      "The backup didn't load into a new database. The log shows what the database said.",
    );
  }
}

/** Removes everything a test made; each part is tried, whatever happened to the others. */
async function removeTest(
  docker: DockerClient,
  runId: string,
  out: (text: string) => void,
): Promise<void> {
  const name = testName(runId);
  const tries = async (work: () => Promise<unknown>, what: string) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await work();
        return;
      } catch (error) {
        if ((error as { status?: number }).status === 404) return;
        if (attempt === 3) {
          out(`Couldn't remove the test's ${what}: ${(error as Error).message}\n`);
          return;
        }
        await Bun.sleep(1_000);
      }
    }
  };
  await tries(() => docker.removeContainer(name, { force: true }), "database");
  await tries(() => docker.removeNetwork(name), "network");
  await tries(() => docker.removeVolume(name, true), "data");
  await removeScratch(docker, runId);
}

/**
 * At the runner's start: what a test left behind when an earlier runner process stopped halfway
 * (spec 53.2) is removed, with its helpers. Returns how many tests were cleaned up.
 */
export async function removeLeftTests(docker: DockerClient): Promise<number> {
  const runs = new Set<string>();
  const note = (labels: Record<string, string> | null | undefined) => {
    const run = labels?.[RESTORE_TEST_LABEL];
    if (run && /^[0-9a-f-]{36}$/.test(run)) runs.add(run);
  };
  for (const item of await docker.listContainers({ labels: [RESTORE_TEST_LABEL] }))
    note(item.Labels);
  for (const item of await docker.listVolumes([RESTORE_TEST_LABEL])) note(item.Labels);
  for (const item of await docker.listNetworks([RESTORE_TEST_LABEL])) note(item.Labels);
  for (const run of runs) {
    const helpers = await docker.listContainers({ labels: [`${BACKUP_RUN_LABEL}=${run}`] });
    for (const helper of helpers) {
      await docker.removeContainer(helper.Id, { force: true }).catch(() => {});
    }
    await removeTest(docker, run, () => {});
  }
  return runs.size;
}
