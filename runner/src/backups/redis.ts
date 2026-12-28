// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are the shell's own ${NAME} syntax.
import type { RunnerDestination } from "@nearzero/shared";
import {
  COUNT_KEYS,
  type DatabaseTarget,
  HELPER_SCRIPT,
  needs,
  preamble,
  rcloneCat,
  shellWord,
  stage,
} from "./database-steps.ts";
import { HELPER_FILES_DIR, type HelperStep, SCRATCH_PATH } from "./helpers.ts";
import { destinationFiles } from "./rclone.ts";
import { BackupStepError } from "./work.ts";

/**
 * Loading a Redis snapshot (spec 66.8). Redis reads one only when it starts, so nothing can be sent
 * to the running database. The snapshot is loaded by a second Redis of the same image into the
 * run's scratch volume first: when it doesn't load, the database's own data was never touched. That
 * Redis then writes the append-only files the database starts from, and only those take the place
 * of the old ones in the data volume.
 */

const PREPARED = `${SCRATCH_PATH}/redis`;
const SNAPSHOT = "dump.rdb";

/** The image's own entrypoint starts the server, so it runs as the image's user with its modules. */
const START_REDIS =
  'start() { if command -v docker-entrypoint.sh >/dev/null 2>&1; then exec docker-entrypoint.sh redis-server "$@"; fi; exec redis-server "$@"; }';

/** Brings the snapshot, unpacked, into a folder any image's user may write to. */
export function fetchSnapshotStep(
  toolsImage: string,
  destination: RunnerDestination,
  key: string,
  volume: string,
  folder: "redis" | null,
): HelperStep {
  const target = folder ? `/target/${folder}` : "/target";
  return {
    title: "Fetching the backup",
    image: toolsImage,
    argv: ["sh", `${HELPER_FILES_DIR}/${HELPER_SCRIPT}`],
    env: { HOME: "/tmp" },
    mounts: [{ source: volume, target: "/target" }],
    files: [
      ...destinationFiles(destination),
      {
        name: HELPER_SCRIPT,
        content: [
          ...preamble(),
          ...(folder ? [`mkdir -p ${target}`, `chmod 777 ${target}`] : []),
          `${stage(rcloneCat(destination, key), "download")} | ${stage("gzip -dc", "gzip")} > ${target}/${SNAPSHOT}`,
          needs("download", "Reading the backup from its destination failed", 12),
          needs("gzip", "The backup file doesn't decompress", 11),
          `chmod 644 ${target}/${SNAPSHOT}`,
          "",
        ].join("\n"),
      },
    ],
  };
}

/** What the run says for these scripts' own exit statuses, in place of the number. */
const REASONS: Record<number, string> = {
  14: "The server's disk has no room for the restored data, so nothing was changed.",
  15: "Redis couldn't load this backup, so nothing was changed. The log shows what it said.",
  16: "Redis couldn't write the restored data to the disk, so nothing was changed.",
};

/** The same failure, saying what it means when one of these scripts ended on its own. */
export function redisReason(error: unknown): unknown {
  const reason = error instanceof BackupStepError ? REASONS[error.exitCode ?? 0] : undefined;
  return reason ? new BackupStepError(reason) : error;
}

/**
 * Starts Redis on a socket only it and this script reach, waits until it has loaded the snapshot,
 * has it write its append-only files and stops it. What Redis said is printed when it fails.
 */
export function prepareScript(dir: string = PREPARED, socket = "/tmp/nz-redis.sock"): string {
  return [
    "exec </dev/null",
    `cd ${shellWord(dir)} || exit 1`,
    "said=/tmp/nz-redis.log",
    START_REDIS,
    `start --dir ${shellWord(dir)} --dbfilename ${SNAPSHOT} --save '' --appendonly no --port 0 --unixsocket ${socket} --unixsocketperm 777 >"$said" 2>&1 &`,
    "server=$!",
    `ask() { redis-cli -s ${socket} "$@"; }`,
    'fail() { tail -n 20 "$said" >&2; echo "$1" >&2; kill "$server" 2>/dev/null; exit "$2"; }',
    // It answers LOADING until every key is in.
    'until [ "$(ask ping 2>/dev/null)" = PONG ]; do',
    `  kill -0 "$server" 2>/dev/null || fail "Redis couldn't load the backup, so nothing was changed." 15`,
    "  sleep 1",
    "done",
    `echo "keys $(ask info keyspace | ${COUNT_KEYS})"`,
    `ask config set appendonly yes >/dev/null || fail "Redis couldn't write its data, so nothing was changed." 16`,
    "while :; do",
    "  now=$(ask info persistence)",
    '  case "$now" in',
    "    *aof_rewrite_in_progress:1*|*aof_rewrite_scheduled:1*) sleep 1 ;;",
    "    *aof_last_bgrewrite_status:ok*) break ;;",
    `    *) fail "Redis couldn't write its data, so nothing was changed." 16 ;;`,
    "  esac",
    "done",
    "ask shutdown nosave >/dev/null 2>&1",
    'wait "$server"',
    // The append-only files hold everything now, and Redis would never read the snapshot again.
    `rm -f ${SNAPSHOT}`,
    '[ -n "$(ls -A)" ] || { echo "Redis wrote no data, so nothing was changed." >&2; exit 16; }',
    "",
  ].join("\n");
}

/** Loads the fetched snapshot with the database's own image and leaves its data files behind. */
export function prepareStep(target: Pick<DatabaseTarget, "image">, scratch: string): HelperStep {
  return {
    title: "Loading the backup into a second Redis",
    image: target.image,
    argv: ["sh", `${HELPER_FILES_DIR}/${HELPER_SCRIPT}`],
    mounts: [{ source: scratch, target: SCRATCH_PATH }],
    captureStdout: true,
    files: [{ name: HELPER_SCRIPT, content: prepareScript() }],
  };
}

/**
 * Swaps Redis's own files in its data folder for the prepared ones: these are copied in beside the
 * old ones first, so a disk that fills up changes nothing. Whatever else is in there stays.
 */
export function placeScript(from: string = PREPARED, target = "/target"): string {
  const beside = ".nearzero-restore";
  return [
    `cd ${shellWord(target)} || exit 1`,
    `rm -rf ${beside}`,
    `if ! mkdir ${beside} || ! cp -a ${shellWord(from)}/* ${beside}/; then`,
    `  rm -rf ${beside}`,
    `  echo "The data couldn't be copied into the volume, so nothing was changed." >&2`,
    "  exit 14",
    "fi",
    `rm -rf ${SNAPSHOT} appendonly.aof appendonlydir temp-*.rdb temp-*.aof`,
    `mv ${beside}/* . && rmdir ${beside}`,
  ].join("\n");
}

/** Puts the prepared files into the data volume. Redis is stopped meanwhile. */
export function placeStep(toolsImage: string, volume: string, scratch: string): HelperStep {
  return {
    title: `Putting the data into ${volume}`,
    image: toolsImage,
    argv: ["sh", "-c", placeScript()],
    mounts: [
      { source: volume, target: "/target" },
      { source: scratch, target: SCRATCH_PATH, readOnly: true },
    ],
  };
}

/** How many keys {@link prepareScript} counted. */
export function preparedKeys(stdout: string): number | null {
  const match = /^keys (\d+)$/m.exec(stdout);
  return match ? Number(match[1]) : null;
}

/**
 * How the restore test's own Redis starts (spec 53.2): from the snapshot in its data folder, or
 * from the append-only files an earlier archive of the folder brought.
 */
export function testRedisCommand(mountPath: string): string[] {
  return [
    "sh",
    "-c",
    [
      START_REDIS,
      `cd ${shellWord(mountPath)} || exit 1`,
      "aof=no",
      "if [ -e appendonlydir ] || [ -e appendonly.aof ]; then aof=yes; fi",
      `start --dir ${shellWord(mountPath)} --dbfilename ${SNAPSHOT} --save '' --appendonly "$aof" --requirepass "$NEARZERO_REDIS_PASSWORD"`,
    ].join("\n"),
  ];
}
