import { readFile } from "node:fs/promises";
import {
  type DatabaseBackupKind,
  destinationSecrets,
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
  type LoadedFormat,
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
import { countNamespacesStep, listObjects, loadLibsqlDump } from "./libsql.ts";
import { downloadStep, remoteStatStep, statSize } from "./rclone.ts";
import { fetchSnapshotStep, testRedisCommand } from "./redis.ts";
import { watchedSpace, watchSpaceStep } from "./volume-steps.ts";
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
 * all without room to spare; the free disk is watched for as long as it is there. Only the
 * backup's own fault is a failure; anything else, a full disk or a database that didn't start, is
 * "not tested" with the reason.
 */

const MB = 1024 * 1024;
/** Free disk a database test needs: this many times what the dump unpacks to, and 1 GB. */
const DISK_TIMES = 3;
/** A 0.1.x Postgres archive is compressed inside, so its database is far bigger than the file. */
const DISK_TIMES_COMPRESSED = 12;
const DISK_EXTRA = 1024 * MB;
/** Memory left to the server beyond what the test's database may use. */
const MEMORY_SPARE = 256 * MB;
/**
 * Free disk a test never goes under: it stops there. An empty database takes a few hundred MB, so
 * a test that had room to start doesn't end for that alone.
 */
const DISK_FLOOR = 512 * MB;
const DISK_WATCH_SECONDS = 2;
/** A libSQL dump is loaded through the runner's own memory, which a test keeps small. */
const LIBSQL_TEST_MAX = 128 * MB;
const START_MS = 5 * 60_000;

/** The test couldn't be made: says nothing about the backup. */
class NotTested extends Error {}
/** The test's database ended while it was starting. */
class DidntStart extends NotTested {}
/** The backup can't be restored. */
class Failed extends Error {}

const GONE = "The backup file was deleted from its destination before it could be tested.";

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

/** The file's size at its destination, or null when it isn't there. */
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
      `The destination couldn't be read (rclone exit code ${stat.exitCode ?? "none"}).`,
    );
  }
  return statSize(stat.stdout);
}

interface WholeFile {
  bytes: number;
  unpackedBytes: number;
  files: number | null;
  format: BackupFormat | null;
  /** What the check printed, with the roles a Postgres dump names (`namedRoles`). */
  checked: string;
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
      const [checked] = await steps(helpers, [
        checkStep(image, kind, destination, key, { measure: true, roles: kind === "postgres" }),
      ]);
      const size = measured(checked?.stdout ?? "");
      if (!size) throw new NotTested("The size of the unpacked backup couldn't be read.");
      return {
        bytes,
        unpackedBytes: size.bytes,
        files: size.files,
        format: checkedFormat(checked?.stdout ?? ""),
        checked: checked?.stdout ?? "",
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
        throw new Failed("The backup file couldn't be read from its destination to its end.");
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
      throw new DidntStart(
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

const DISK_FILLED = "The server's disk was filling up, so the test stopped.";

/**
 * What a database and its clients say when a write finds no room: only on a line that is an
 * error, since a backup's own rows can be printed beside one.
 */
export function saysDiskFull(text: string): boolean {
  return (
    /(?:error|fatal|panic|errcode|errno|warning)[^\n]*no space left on device/i.test(text) ||
    /\b(?:errcode|errno|error number):? ?28\b/i.test(text)
  );
}

interface Disk {
  /** The least free space seen so far, in bytes. */
  lowest: number | null;
  /** The database or its client said a write found no room. */
  full: boolean;
}

/**
 * Does the work while a helper watches the server's free disk, and stops it before the disk is
 * full (spec 53.2): a load can take far more room than was asked for at its start, or something
 * else can fill the disk meanwhile. Whatever the work was doing then, the test ends as not
 * tested. The least free space is kept, because a database that failed for want of room gives
 * its files back at once, and the disk looks free again a moment later.
 */
export async function whileWatchingDisk<T>(
  helpers: HelperContext,
  image: string,
  scratch: string,
  work: (watched: HelperContext, disk: Disk) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  const over = new AbortController();
  const onAbort = () => {
    stop.abort();
    over.abort();
  };
  helpers.signal.addEventListener("abort", onAbort, { once: true });
  if (helpers.signal.aborted) onAbort();
  const disk: Disk = { lowest: null, full: false };
  let why: string | null = null;
  let said = "";
  const watch = runHelper(
    {
      ...helpers,
      signal: over.signal,
      out: (text) => {
        said += text;
        const whole = said.lastIndexOf("\n") + 1;
        const least = watchedSpace(said.slice(0, whole));
        said = said.slice(whole);
        if (least !== null) disk.lowest = Math.min(least, disk.lowest ?? least);
      },
    },
    watchSpaceStep(image, scratch, DISK_FLOOR, DISK_WATCH_SECONDS),
    85,
  )
    .catch(() => null)
    .then((ended) => {
      if (over.signal.aborted) return;
      why = ended?.exitCode === 0 ? DISK_FILLED : "The server's free disk couldn't be watched.";
      stop.abort();
    });
  let printed = "";
  const watched: HelperContext = {
    ...helpers,
    signal: stop.signal,
    out: (text) => {
      printed = (printed + text).slice(-8_192);
      if (saysDiskFull(printed)) disk.full = true;
      helpers.out(text);
    },
  };
  try {
    return await work(watched, disk);
  } catch (error) {
    if (why !== null && !helpers.signal.aborted) throw new NotTested(why);
    throw error;
  } finally {
    over.abort();
    await watch;
    helpers.signal.removeEventListener("abort", onAbort);
  }
}

/** Why a load stopped, when it wasn't the backup's fault: memory, a full disk, a dead database. */
export async function notItsFault(
  helpers: Pick<HelperContext, "docker">,
  id: string,
  disk: Disk,
  memoryBytes: number,
  { readsAtStart = false }: { readsAtStart?: boolean } = {},
): Promise<string | null> {
  // The database's own last lines were just printed, so what it said of the disk is known too.
  if (disk.full || (disk.lowest !== null && disk.lowest < DISK_FLOOR)) {
    return "The server's disk filled up while the backup was loading.";
  }
  const details = await helpers.docker.findContainer(id).catch(() => null);
  const outOfMemory = `The test's database ran out of the ${formatBytes(memoryBytes)} of memory it may use.`;
  if (details?.State.OOMKilled) return outOfMemory;
  if (!details?.State.Running) {
    // Redis ends by itself when the file it starts from can't be read; killed is something else.
    if (readsAtStart && details && details.State.ExitCode < 128) return null;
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
  return null;
}

/**
 * How the second database is started when the image's own command isn't enough, or null: MySQL
 * without its binary log, which would write everything loaded to the disk a second time, and a
 * libSQL data folder with every namespace in it readable. An image that starts another way than
 * the official ones is left alone.
 */
export function testCommand(
  kind: DatabaseBackupKind,
  format: BackupFormat,
  imageCommand: readonly string[],
): string[] | null {
  const program = imageCommand[0]?.split("/").at(-1) ?? "";
  if ((kind === "mysql" || kind === "mariadb") && ["mysqld", "mariadbd"].includes(program)) {
    return [...imageCommand, "--skip-log-bin"];
  }
  if (kind === "libsql" && format === "tar" && program === "sqld") {
    return [...imageCommand, "--enable-namespaces"];
  }
  return null;
}

async function imageCommandOf(docker: DockerClient, image: string): Promise<string[]> {
  const details = await docker
    .json<{ Config?: { Cmd?: string[] | null } | null }>(
      "GET",
      `/images/${encodeURIComponent(image)}/json`,
    )
    .catch(() => null);
  return details?.Config?.Cmd ?? [];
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
  command: string[] | null = null,
): Record<string, unknown> {
  const name = testName(runId);
  return {
    Image: image,
    ...(command ? { Cmd: command } : {}),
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
        (format === "tar" && params.kind !== "libsql" && params.kind !== "redis") ||
        (format === "pgdump" && params.kind !== "postgres") ||
        (format === "rdb" && params.kind !== "redis") ||
        (params.kind === "redis" && format !== "rdb" && format !== "tar")
      ) {
        throw new Failed("The backup file isn't a dump this database can load.");
      }
      await requireRoom(helpers, image, scratch, file, params.memoryBytes);
      const items = await whileWatchingDisk(helpers, image, scratch, (watched, disk) =>
        loadAndCount(watched, disk, image, target, params, { ...file, format }, scratch),
      );
      return {
        result: "passed",
        bytes: file.bytes,
        unpackedBytes: file.unpackedBytes,
        items,
      };
    } finally {
      await removeTest(docker, params.runId, helpers.out);
    }
  });
}

/** Starts the second database, loads the backup into it and counts what is there then. */
async function loadAndCount(
  helpers: HelperContext,
  disk: Disk,
  image: string,
  target: DatabaseTarget,
  params: ParsedCommandParams<"restore.test-database">,
  file: WholeFile & { format: BackupFormat },
  scratch: string,
): Promise<number | null> {
  const { docker } = helpers;
  const { format } = file;
  const name = testName(params.runId);
  const labels = testLabels(params.runId);
  let id: string | null = null;
  try {
    const live = params.container ? await docker.findContainer(params.container) : null;
    if (live) target.image = live.Image;
    else await ensureImage(docker, params.image, helpers.out, helpers.signal);
    await docker.createNetwork(name, labels);
    await docker.createVolume(name, labels);
    if (format === "tar") {
      await steps(helpers, [unpackFromBucketStep(image, name, params.destination, params.key)]);
    }
    // Redis reads a snapshot when it starts, so that is its load.
    if (format === "rdb") {
      await steps(helpers, [fetchSnapshotStep(image, params.destination, params.key, name, null)]);
    }
    helpers.out("→ Starting a second database for the test\n");
    const redis = params.kind === "redis";
    const command = redis
      ? testRedisCommand(params.mountPath)
      : testCommand(params.kind, format, await imageCommandOf(docker, target.image));
    id = await docker.createContainer(
      name,
      testContainerConfig(params.runId, target.image, params, command),
    );
    await docker.startContainer(id);
    try {
      await waitUntilReady(helpers, id, params, () =>
        libsqlAnswers(helpers, image, target, scratch),
      );
    } catch (error) {
      // Redis reads the backup as it starts, so one that ends there didn't load it.
      if (!redis || !(error instanceof DidntStart)) throw error;
      throw new LoadStopped(DIDNT_LOAD);
    }
    helpers.out("✓ Starting a second database for the test\n");
    if (format === "tar" && !redis && command !== null)
      return await countNamespaces(helpers, image, target);
    if (format !== "tar" && format !== "rdb") {
      if (params.kind === "postgres") {
        const { destination, key } = params;
        await bringRoles(
          helpers,
          target,
          { toolsImage: image, scratch, destination, key, format, checked: file.checked },
          params.rolesFrom,
        );
      }
      await load(helpers, image, target, params, format, scratch);
    }
    if (params.kind === "libsql") {
      const objects = await listObjects(helpers, image, target, scratch, 9);
      return objects.filter((item) => item.type === "table").length;
    }
    return countedItems((await steps(helpers, [countStep(target)]))[0]?.stdout ?? "");
  } catch (error) {
    if (helpers.signal.aborted || error instanceof Failed) throw error;
    if (id) {
      await showOutput(helpers, id);
      if (error instanceof LoadStopped) {
        const reason = await notItsFault(helpers, id, disk, params.memoryBytes, {
          readsAtStart: params.kind === "redis",
        });
        throw reason ? new NotTested(reason) : new Failed(error.message);
      }
    }
    throw error;
  }
}

/** The load itself stopped: the backup's fault, unless the test's database died under it. */
class LoadStopped extends Error {}

const DIDNT_LOAD =
  "The backup didn't load into a new database. The log shows what the database said.";

/** A libSQL data folder is there as soon as it starts; reading each namespace is its test. */
async function countNamespaces(
  helpers: HelperContext,
  image: string,
  target: DatabaseTarget,
): Promise<number | null> {
  try {
    const [counted] = await steps(helpers, [countNamespacesStep(image, target, target.host)]);
    return countedItems(counted?.stdout ?? "");
  } catch (error) {
    if (error instanceof BackupStepError && error.exitCode === 22) {
      throw new LoadStopped(DIDNT_LOAD);
    }
    throw error;
  }
}

async function load(
  helpers: HelperContext,
  image: string,
  target: DatabaseTarget,
  params: ParsedCommandParams<"restore.test-database">,
  format: LoadedFormat,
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
            fresh: true,
          }),
        ],
        scratch,
      ),
    );
  } catch (error) {
    if (helpers.signal.aborted) throw error;
    // It was read whole a moment ago: deleted since, or the store had a bad moment.
    if (error instanceof BackupStepError && error.exitCode === 12) {
      const size = await fileSize(helpers, image, params.destination, params.key);
      throw new NotTested(
        size === null ? GONE : "Reading the backup from its destination stopped before its end.",
      );
    }
    // libSQL answers a load with its error, which isn't in the database's own output.
    if (params.kind === "libsql" && error instanceof Error && !(error instanceof BackupStepError)) {
      helpers.out(`${error.message}\n`);
    }
    throw new LoadStopped(DIDNT_LOAD);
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
