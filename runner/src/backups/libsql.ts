// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are the shell's own ${NAME} syntax.
import type { DockerClient } from "../docker/client.ts";
import {
  type DatabaseTarget,
  LIBSQL_SCRIPT_FILE,
  libsqlExchangeStep,
  libsqlRequestHead,
} from "./database-steps.ts";
import {
  HELPER_FILES_DIR,
  type HelperContext,
  type HelperStep,
  readScratchFile,
  runHelper,
  SCRATCH_PATH,
  writeScratchFile,
} from "./helpers.ts";

/**
 * Loading a libSQL dump (spec 08 8.3). libSQL takes SQL over its HTTP API (Hrana pipelines), so
 * the runner builds the requests itself and a helper on the database's network sends them,
 * each from a file in the scratch volume, with the credentials in a file written into the
 * helper (database-steps.ts): one request lists the tables, views and triggers, the next drops
 * them and runs the dump, in one transaction.
 */

/** Dumps larger than this are refused (the request is built in memory). */
export const LIBSQL_RESTORE_MAX_BYTES = 512 * 1024 * 1024;

const NOT_ITS_OWN =
  "name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE 'libsql\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream%' ESCAPE '\\'";
const LIST_OBJECTS = `SELECT type, name FROM sqlite_schema WHERE type IN ('table', 'view', 'trigger') AND ${NOT_ITS_OWN}`;
const COUNT_TABLES = `SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND ${NOT_ITS_OWN}`;

interface PipelineResult {
  type: "ok" | "error";
  response?: { type: string; result?: { rows?: { type: string; value?: unknown }[][] } };
  error?: { message?: string };
}

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

type SqlState = "code" | "single" | "double" | "bracket" | "backtick" | "block";

/** Where a line of SQL leaves the reader: inside a string, a quoted name or a comment, or not. */
function stateAfter(line: string, start: SqlState): SqlState {
  let state = start;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    const next = line[index + 1];
    switch (state) {
      case "code":
        if (char === "'") state = "single";
        else if (char === '"') state = "double";
        else if (char === "[") state = "bracket";
        else if (char === "`") state = "backtick";
        else if (char === "-" && next === "-") return "code";
        else if (char === "/" && next === "*") {
          state = "block";
          index++;
        }
        break;
      // A doubled quote inside a string closes and opens it again, which comes to the same.
      case "single":
        if (char === "'") state = "code";
        break;
      case "double":
        if (char === '"') state = "code";
        break;
      case "bracket":
        if (char === "]") state = "code";
        break;
      case "backtick":
        if (char === "`") state = "code";
        break;
      case "block":
        if (char === "*" && next === "/") {
          state = "code";
          index++;
        }
        break;
    }
  }
  return state;
}

/**
 * The dump without its own transaction lines, so it runs inside the restore's transaction. Only a
 * line that is a statement of its own is dropped: a text value whose line reads `COMMIT;` stays
 * exactly as it is (B2-21). The pinned libSQL server writes line breaks in values as
 * replace('…\n…','\n',char(10)), but a dump from another version or tool may carry them as
 * they are.
 */
export function unwrapDump(sql: string): string {
  const kept: string[] = [];
  let state: SqlState = "code";
  for (const line of sql.split("\n")) {
    if (state === "code") {
      const trimmed = line.trim().toUpperCase();
      if (trimmed === "BEGIN TRANSACTION;" || trimmed === "BEGIN;" || trimmed === "COMMIT;") {
        continue;
      }
    }
    kept.push(line);
    state = stateAfter(line, state);
  }
  return kept.join("\n");
}

/**
 * Whether a dump stops before its end. libSQL's own dump is one transaction, and a dump cut
 * between two statements would load without an error, with the rest of the rows missing.
 */
export function dumpCutShort(sql: string): boolean {
  const opens = /^\s*BEGIN(?: TRANSACTION)?;\s*$/im.test(sql.slice(0, 4096));
  return opens && !/(?:^|\n)\s*COMMIT;\s*$/i.test(sql.slice(-4096));
}

/** The statements that replace the database's objects with the dump's. */
export function restoreSql(objects: { type: string; name: string }[], dump: string): string {
  const order = { trigger: 0, view: 1, table: 2 } as Record<string, number>;
  const drops = [...objects]
    .sort((a, b) => (order[a.type] ?? 3) - (order[b.type] ?? 3))
    .map((item) => `DROP ${item.type.toUpperCase()} IF EXISTS ${quoteIdentifier(item.name)};`);
  return ["PRAGMA foreign_keys=OFF;", "BEGIN;", ...drops, unwrapDump(dump), "COMMIT;"].join("\n");
}

export function pipelineBody(requests: unknown[]): string {
  return JSON.stringify({ baton: null, requests: [...requests, { type: "close" }] });
}

export function pipelineErrors(answer: string): string | null {
  let parsed: { results?: PipelineResult[] };
  try {
    parsed = JSON.parse(answer) as { results?: PipelineResult[] };
  } catch {
    return "libSQL's answer wasn't readable.";
  }
  const failed = (parsed.results ?? []).find((result) => result.type === "error");
  if (failed) return failed.error?.message ?? "libSQL refused the request.";
  return null;
}

export function objectsFrom(answer: string): { type: string; name: string }[] {
  const parsed = JSON.parse(answer) as { results?: PipelineResult[] };
  const rows = parsed.results?.[0]?.response?.result?.rows ?? [];
  return rows
    .map((row) => ({ type: String(row[0]?.value ?? ""), name: String(row[1]?.value ?? "") }))
    .filter((item) => item.name !== "" && ["table", "view", "trigger"].includes(item.type));
}

function postStep(
  toolsImage: string,
  target: DatabaseTarget,
  scratch: string,
  title: string,
  body: { file: string; bytes: number },
  answer: string,
): HelperStep {
  const step = libsqlExchangeStep(toolsImage, target, {
    title,
    method: "POST",
    path: "/v2/pipeline",
    body: { file: `${SCRATCH_PATH}/${body.file}`, bytes: body.bytes },
    answerFile: `${SCRATCH_PATH}/${answer}`,
  });
  return { ...step, mounts: [{ source: scratch, target: SCRATCH_PATH }] };
}

async function post(
  context: HelperContext,
  toolsImage: string,
  target: DatabaseTarget,
  scratch: string,
  title: string,
  body: string,
  index: number,
): Promise<string> {
  const docker: DockerClient = context.docker;
  const bytes = new TextEncoder().encode(body);
  await writeScratchFile(
    docker,
    toolsImage,
    context.runId,
    scratch,
    `request-${index}.json`,
    bytes,
  );
  context.out(`→ ${title}\n`);
  const result = await runHelper(
    context,
    postStep(
      toolsImage,
      target,
      scratch,
      title,
      { file: `request-${index}.json`, bytes: bytes.length },
      `answer-${index}.json`,
    ),
    100 + index,
  );
  if (result.exitCode !== 0) {
    throw new Error(`${title} failed (exit code ${result.exitCode ?? "none"}).`);
  }
  const answer = new TextDecoder().decode(
    await readScratchFile(
      docker,
      toolsImage,
      context.runId,
      scratch,
      `answer-${index}.json`,
      16 * 1024 * 1024,
    ),
  );
  const problem = pipelineErrors(answer);
  if (problem) throw new Error(`${title} failed: ${problem}`);
  context.out(`✓ ${title}\n`);
  return answer;
}

/** The database's tables, views and triggers. */
export async function listObjects(
  context: HelperContext,
  toolsImage: string,
  target: DatabaseTarget,
  scratch: string,
  index: number,
): Promise<{ type: string; name: string }[]> {
  const listed = await post(
    context,
    toolsImage,
    target,
    scratch,
    "Listing the database's tables",
    pipelineBody([{ type: "execute", stmt: { sql: LIST_OBJECTS } }]),
    index,
  );
  return objectsFrom(listed);
}

/**
 * The script that counts the tables of every namespace in a data folder (spec 53.2). libSQL takes
 * the namespace from the first part of the request's Host; a folder it doesn't know as one (404,
 * left by a namespace deleted since) is passed over, and one it can't read stops the count.
 */
export function countNamespacesScript(target: Pick<DatabaseTarget, "host" | "port">): string {
  const files = HELPER_FILES_DIR;
  return [
    "exec </dev/null",
    'S="${NZ_STATUS:-/tmp/nz-status}"; mkdir -p "$S"',
    `find "\${NZ_DATA:-/data}" -mindepth 3 -maxdepth 3 -type d -path '*/dbs/*' | sort > "$S/folders"`,
    "tables=0; namespaces=0",
    "while IFS= read -r folder; do",
    '  name="${folder##*/}"',
    '  case "$name" in *[!A-Za-z0-9_-]*) echo "Passed over $name: not a name a request can carry." >&2; continue ;; esac',
    `  sed "s/^Host: [^.]*/Host: $name/" "\${NZ_FILES:-${files}}/request" > "$S/request"`,
    `  NZ_STATUS="$S" nc ${target.host} ${target.port} -e sh "\${NZ_FILES:-${files}}/${LIBSQL_SCRIPT_FILE}"`,
    '  status=$(head -n 1 "$S/answer")',
    '  case "$status" in',
    '    "HTTP/1."?" 200"*) ;;',
    '    "HTTP/1."?" 404"*) echo "Passed over $name: libSQL has no such namespace." >&2; continue ;;',
    '    *) echo "The namespace $name couldn\'t be read. libSQL answered: $status" >&2; exit 22 ;;',
    "  esac",
    `  count=$(sed -n 's/.*"rows":\\[\\[{"type":"integer","value":"\\([0-9]*\\)"}\\]\\].*/\\1/p' "$S/answer")`,
    '  [ -n "$count" ] || { echo "The namespace $name couldn\'t be read. libSQL answered: $(tail -n 1 "$S/answer" | cut -c 1-500)" >&2; exit 22; }',
    "  tables=$((tables + count)); namespaces=$((namespaces + 1))",
    'done < "$S/folders"',
    '[ "$namespaces" -gt 0 ] || { echo "The data folder holds no namespace libSQL can read." >&2; exit 22; }',
    'echo "Namespaces read: $namespaces." >&2',
    'echo "$tables"',
    "",
  ].join("\n");
}

/** One connection: the request goes out, and the whole answer is kept. */
const NAMESPACE_EXCHANGE = 'cat "$NZ_STATUS/request"; cat > "$NZ_STATUS/answer"\n';

/** Counts the tables of every namespace in the data volume of a running libSQL. */
export function countNamespacesStep(
  toolsImage: string,
  target: DatabaseTarget,
  volume: string,
): HelperStep {
  const body = pipelineBody([{ type: "execute", stmt: { sql: COUNT_TABLES } }]);
  return {
    title: "Counting the tables in every namespace",
    image: toolsImage,
    network: target.network,
    argv: ["sh", `${HELPER_FILES_DIR}/count.sh`],
    env: { HOME: "/tmp" },
    mounts: [{ source: volume, target: "/data", readOnly: true }],
    captureStdout: true,
    files: [
      {
        name: "request",
        content: `${libsqlRequestHead(
          { ...target, host: "namespace.nearzero" },
          { method: "POST", path: "/v2/pipeline", bodyBytes: Buffer.byteLength(body) },
        )}${body}`,
      },
      { name: LIBSQL_SCRIPT_FILE, content: NAMESPACE_EXCHANGE },
      { name: "count.sh", content: countNamespacesScript(target) },
    ],
  };
}

/** Replaces the libSQL database's contents with the dump in the scratch volume (dump.sql). */
export async function loadLibsqlDump(
  context: HelperContext,
  toolsImage: string,
  target: DatabaseTarget,
  scratch: string,
): Promise<void> {
  const dump = new TextDecoder().decode(
    await readScratchFile(
      context.docker,
      toolsImage,
      context.runId,
      scratch,
      "dump.sql",
      LIBSQL_RESTORE_MAX_BYTES,
    ),
  );
  if (dump.trim() === "")
    throw new Error("The backup holds an empty dump, so nothing was restored.");
  if (dumpCutShort(dump))
    throw new Error("The backup stops before its end, so nothing was restored.");
  const objects = await listObjects(context, toolsImage, target, scratch, 1);
  await post(
    context,
    toolsImage,
    target,
    scratch,
    `Replacing ${objects.length} ${objects.length === 1 ? "object" : "objects"} with the dump`,
    pipelineBody([{ type: "sequence", sql: restoreSql(objects, dump) }]),
    2,
  );
}
