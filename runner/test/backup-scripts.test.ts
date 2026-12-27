import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { DatabaseBackupKind } from "@nearzero/shared";
import {
  archiveRolesStep,
  checkArchiveScript,
  checkedFormat,
  checkScript,
  countedItems,
  type DatabaseTarget,
  dumpScript,
  LIBSQL_DUMP_CUT,
  libsqlExchangeScript,
  loadScript,
  measured,
  POSTGRES_RESET,
  unpackFromBucketStep,
} from "../src/backups/database-steps.ts";
import { namedRoles } from "../src/backups/dump-roles.ts";
import { countNamespacesStep } from "../src/backups/libsql.ts";
import { watchedSpace, watchSpaceScript } from "../src/backups/volume-steps.ts";
import { createTar } from "../src/docker/tar.ts";

/**
 * The scripts backup helpers run (spec 08 8.3, 23.1; R3-50, R3-45, R2-06), run here with a real
 * shell, gzip, sed and tar, and stand-ins for rclone and the database clients: a dump streams
 * through gzip into the bucket and fails with the right reason when any stage fails; a restore is
 * checked whole and its format told from its first bytes; a load commits only a whole file, goes
 * into the database it is told to, and drops the lines of a MySQL dump that would switch to
 * another database.
 */

let dir = "";
let bin = "";

const DESTINATION = {
  provider: "minio" as const,
  endpoint: "http://minio.internal:9000",
  bucket: "backups",
  region: "us-east-1",
  accessKeyId: "AKID",
  secretAccessKey: "SECRET",
};

function target(kind: DatabaseBackupKind, database: string | null = "app"): DatabaseTarget {
  return {
    kind,
    image: "db",
    network: "nearzero-edge",
    host: "shop-db",
    port: 5432,
    database,
    user: "app",
    password: "pw",
    rootPassword: "root",
  };
}

/** A stand-in program that records its arguments and what it read, and can be told to fail. */
async function fake(name: string, body: string): Promise<void> {
  const path = join(bin, name);
  await writeFile(path, `#!/bin/sh\necho "$0 $*" >> "$NZ_CALLS"\n${body}\n`);
  await chmod(path, 0o755);
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "nz-backup-scripts-"));
  bin = join(dir, "bin");
  await mkdir(bin);
  // rclone: `rcat` stores standard input as the upload; `cat` prints the stored download.
  await fake(
    "rclone",
    `[ "$1" = "--ca-cert" ] && shift 2
cmd=$1; shift
case "$cmd" in
  rcat) [ -n "$NZ_FAIL_UPLOAD" ] && { cat >/dev/null; exit 5; }; cat > "$NZ_UPLOAD" ;;
  cat)
    [ -n "$NZ_FAIL_DOWNLOAD" ] && exit 6
    count=""; prev=""
    for a in "$@"; do [ "$prev" = "--count" ] && count=$a; prev=$a; done
    if [ -n "$count" ]; then head -c "$count" "$NZ_DOWNLOAD"; else cat "$NZ_DOWNLOAD"; fi ;;
esac`,
  );
  await fake(
    "pg_dump",
    `printf 'CREATE TABLE items (id int);\\nINSERT INTO items VALUES (1);\\n'
[ -n "$NZ_FAIL_DUMP" ] && exit 1
exit 0`,
  );
  await fake("psql", `case "$*" in *ensure.sql*) exit 0 ;; esac\ncat > "$NZ_LOADED"\nexit 0`);
  // pg_restore turns a 0.1.x archive into SQL on its standard output.
  await fake(
    "pg_restore",
    `cat >/dev/null\nprintf '%s\\n' "\${NZ_ARCHIVE_SQL:-CREATE TABLE from_archive();}"\n[ -n "$NZ_FAIL_RESTORE" ] && exit 1\nexit 0`,
  );
  await fake(
    "mysql",
    `case "$*" in *@@GLOBAL*) echo "$NZ_TRUSTED"; exit 0 ;; *--execute=*) exit 0 ;; esac
cat > "$NZ_LOADED"\nexit "\${NZ_LOAD_EXIT:-0}"`,
  );
  await fake("mongorestore", `cat > "$NZ_LOADED"\nexit 0`);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  calls: string;
}

async function run(script: string, env: Record<string, string> = {}, stdin?: string): Promise<Run> {
  const work = await mkdtemp(join(dir, "run-"));
  const path = join(work, "steps.sh");
  await writeFile(path, script);
  const calls = join(work, "calls");
  await writeFile(calls, "");
  const child = Bun.spawn(["sh", path], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      NZ_RCLONE: join(bin, "rclone"),
      NZ_STATUS: join(work, "status"),
      NZ_CALLS: calls,
      NZ_UPLOAD: join(work, "upload"),
      NZ_LOADED: join(work, "loaded"),
      ...env,
    },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, stdout, stderr, calls: await readFile(calls, "utf8") };
}

async function download(content: Uint8Array | string): Promise<string> {
  const path = join(await mkdtemp(join(dir, "file-")), "backup");
  await writeFile(path, content);
  return path;
}

describe("a dump streams into the bucket (R3-50)", () => {
  test("pg_dump's output goes through gzip into rclone rcat, with nothing on the disk", async () => {
    const script = dumpScript(target("postgres"), DESTINATION, "shop/daily/x.sql.gz");
    const result = await run(script);
    expect(result.code).toBe(0);
    expect(result.calls).toContain("rclone rcat nearzero:backups/shop/daily/x.sql.gz");
    expect(result.calls).toContain(
      "pg_dump --host=shop-db --port=5432 --username=app --dbname=app",
    );
    // Nothing is written to the scratch volume (it is mounted read-only for this step).
    expect(script).not.toMatch(/> ?'?\/backup/);
  });

  test("the uploaded file is the dump, compressed", async () => {
    const work = await mkdtemp(join(dir, "upload-"));
    const upload = join(work, "upload");
    const result = await run(dumpScript(target("postgres"), DESTINATION, "k"), {
      NZ_UPLOAD: upload,
    });
    expect(result.code).toBe(0);
    expect(gunzipSync(await readFile(upload)).toString()).toBe(
      "CREATE TABLE items (id int);\nINSERT INTO items VALUES (1);\n",
    );
  });

  test("a dump that stops part-way fails as the dump, an upload that fails fails as the upload", async () => {
    const dumpFailed = await run(dumpScript(target("postgres"), DESTINATION, "k"), {
      NZ_FAIL_DUMP: "1",
    });
    expect(dumpFailed.code).toBe(10);
    expect(dumpFailed.stderr).toContain("The dump stopped before it finished (exit code 1).");
    const uploadFailed = await run(dumpScript(target("postgres"), DESTINATION, "k"), {
      NZ_FAIL_UPLOAD: "1",
    });
    expect(uploadFailed.code).toBe(12);
    expect(uploadFailed.stderr).toContain("Uploading the dump failed (exit code 5).");
  });

  test("libSQL's /dump answer goes compressed into the bucket too", async () => {
    const work = await mkdtemp(join(dir, "libsql-"));
    const upload = join(work, "upload");
    const script = libsqlExchangeScript(null, { destination: DESTINATION, key: "k" }).replace(
      "/nearzero/libsql-request.http",
      "/dev/null",
    );
    const result = await run(
      script,
      { NZ_UPLOAD: upload },
      "HTTP/1.0 200 OK\r\ncontent-type: text/plain\r\n\r\nCREATE TABLE t(x);\nCOMMIT;\n",
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(gunzipSync(await readFile(upload)).toString()).toBe("CREATE TABLE t(x);\nCOMMIT;\n");
  });

  test("a libSQL dump that stops before its end fails, wherever it stops", async () => {
    const script = libsqlExchangeScript(null, { destination: DESTINATION, key: "k" }).replace(
      "/nearzero/libsql-request.http",
      "/dev/null",
    );
    const rows = "INSERT INTO t VALUES('x');\n".repeat(20_000);
    const head = "HTTP/1.0 200 OK\r\n\r\nPRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n";
    // Between two rows, inside one, and after nothing at all; then whole.
    for (const answer of [
      head + rows,
      `${head}${rows}INSERT INTO t VALUES(X'`,
      "HTTP/1.0 200 OK\r\n\r\n",
    ]) {
      const cut = await run(script, {}, answer);
      expect(cut.code).toBe(13);
      expect(cut.stderr.trim()).toBe(LIBSQL_DUMP_CUT);
    }
    expect((await run(script, {}, `${head}${rows}COMMIT;\n`)).code).toBe(0);
    const uploadFailed = await run(script, { NZ_FAIL_UPLOAD: "1" }, `${head}${rows}COMMIT;\n`);
    expect(uploadFailed.code).toBe(12);
  });
});

describe("a restore is checked whole and its format told first (R2-06, R3-44)", () => {
  const tar = createTar([
    { path: "dbs", type: "directory", mode: 0o755, uid: 0, gid: 0 },
    {
      path: "dbs/default/data",
      type: "file",
      content: new TextEncoder().encode("sqlite"),
      mode: 0o644,
      uid: 0,
      gid: 0,
    },
  ]);

  test("a Postgres archive, a tar archive and an SQL dump", async () => {
    const cases: [Uint8Array, string][] = [
      [gzipSync(Buffer.concat([Buffer.from("PGDMP"), Buffer.alloc(2000, 1)])), "pgdump"],
      [gzipSync(tar), "tar"],
      [gzipSync("-- PostgreSQL database dump\nCREATE TABLE x();\n"), "sql"],
    ];
    for (const [content, format] of cases) {
      const result = await run(checkScript("postgres", DESTINATION, "k"), {
        NZ_DOWNLOAD: await download(content),
      });
      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe(format);
    }
    const mongo = await run(checkScript("mongodb", DESTINATION, "k"), {
      NZ_DOWNLOAD: await download(gzipSync("archive")),
    });
    expect(mongo.stdout.trim()).toBe("mongodb");
  });

  test("a damaged or missing file fails before anything is touched", async () => {
    const whole = gzipSync("CREATE TABLE x();\n".repeat(2000));
    const cut = await run(checkScript("postgres", DESTINATION, "k"), {
      NZ_DOWNLOAD: await download(whole.subarray(0, whole.length - 30)),
    });
    expect(cut.code).toBe(11);
    expect(cut.stderr).toContain("The backup file is damaged: it doesn't decompress");
    const gone = await run(checkScript("postgres", DESTINATION, "k"), {
      NZ_DOWNLOAD: await download(whole),
      NZ_FAIL_DOWNLOAD: "1",
    });
    expect(gone.code).toBe(12);
    expect(gone.stderr).toContain("Reading the backup from its destination failed");
  });
});

describe("a restore test measures what a file unpacks to (spec 53.2)", () => {
  async function stored(content: Uint8Array): Promise<string> {
    const path = join(await mkdtemp(join(dir, "measure-")), "file");
    await writeFile(path, content);
    return path;
  }
  const file = { type: "file" as const, mode: 0o644, uid: 0, gid: 0 };
  // macOS's tar prints an owner's number before the size; servers have GNU tar or BusyBox.
  const listsLikeAServer = () =>
    /GNU|busybox/i.test(Bun.spawnSync(["tar", "--version"]).stdout.toString());

  test("a dump's bytes, with its format still last", async () => {
    const sql = "CREATE TABLE items (id int);\n".repeat(500);
    for (const kind of ["postgres", "mongodb"] as const) {
      const script = checkScript(kind, DESTINATION, "shop-db/daily/f.gz", { measure: true });
      const checked = await run(script, { NZ_DOWNLOAD: await stored(gzipSync(sql)) });
      expect(checked.code).toBe(0);
      expect(measured(checked.stdout)).toEqual({ bytes: sql.length, files: null });
      expect(checked.stdout.trim().split("\n").at(-1)).toBe(kind === "mongodb" ? "mongodb" : "sql");
    }
  });

  test("a volume's archive is read to its end and its files counted, without unpacking it", async () => {
    const tar = createTar([
      { path: "a b", type: "directory", mode: 0o755, uid: 0, gid: 0 },
      { ...file, path: "a b/one.txt", content: new TextEncoder().encode("12345") },
      { ...file, path: "two.txt", content: new TextEncoder().encode("1234567") },
    ]);
    for (const [key, content] of [
      ["shop/daily/v.tar.gz", gzipSync(tar)],
      ["shop/daily/v.tar", tar],
    ] as const) {
      const script = checkArchiveScript(DESTINATION, key, key.endsWith(".tar"));
      const checked = await run(script, { NZ_DOWNLOAD: await stored(content) });
      expect(checked.code).toBe(0);
      const size = measured(checked.stdout);
      expect(size?.files).toBe(2);
      if (listsLikeAServer()) expect(size?.bytes).toBe(12);
    }
  });

  test("a damaged file ends as damaged (11), an unreadable bucket as that (12)", async () => {
    const whole = gzipSync(
      createTar([
        { ...file, path: "one.bin", content: crypto.getRandomValues(new Uint8Array(60_000)) },
      ]),
    );
    const cut = await stored(whole.subarray(0, 30_000));
    const volume = checkArchiveScript(DESTINATION, "shop/daily/v.tar.gz", false);
    expect((await run(volume, { NZ_DOWNLOAD: cut })).code).toBe(11);
    const dump = checkScript("postgres", DESTINATION, "shop-db/daily/f.gz", { measure: true });
    expect((await run(dump, { NZ_DOWNLOAD: cut })).code).toBe(11);
    expect((await run(dump, { NZ_DOWNLOAD: cut, NZ_FAIL_DOWNLOAD: "1" })).code).toBe(12);
    expect((await run(volume, { NZ_DOWNLOAD: cut, NZ_FAIL_DOWNLOAD: "1" })).code).toBe(12);
  });
});

describe("the roles a Postgres backup names (spec 53.3)", () => {
  const DUMP = `-- PostgreSQL database dump
SET SESSION AUTHORIZATION 'it''s him';
ALTER SCHEMA sales OWNER TO shop_owner;
CREATE FUNCTION public.f() RETURNS void
    AS $$ BEGIN
GRANT nothing TO ' || quote_ident(x);
END $$;
ALTER TABLE public."moved OWNER TO x" OWNER TO "Über role";
COPY public.notes (id, body) FROM stdin;
1\tALTER
GRANT ALL ON TABLE public.notes TO not_a_role;
2\tx
\\.
ALTER TABLE public.notes OWNER TO shop_owner;
CREATE POLICY mine ON public.notes FOR SELECT TO reader, "Read, Er" USING ((body = 'sent TO nobody'::text));
CREATE POLICY everyone ON public.notes USING ((body = 'sent TO nobody'::text));
CREATE USER MAPPING FOR mapped SERVER other OPTIONS (
    password 'secret'
);
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON TABLE public.notes FROM once_there;
GRANT SELECT ON TABLE public.notes TO "a ""quoted"" TO b";
GRANT pg_monitor TO monitor WITH ADMIN OPTION;
GRANT ALL ON TABLE public.notes TO CURRENT_USER;
ALTER DEFAULT PRIVILEGES FOR ROLE maker IN SCHEMA public GRANT SELECT ON TABLES TO taker;
ALTER DEFAULT PRIVILEGES FOR ROLE maker REVOKE ALL ON FUNCTIONS FROM PUBLIC;
`;
  const names = (stdout: string) =>
    namedRoles(stdout).map((hex) => Buffer.from(hex, "hex").toString("utf8"));
  const NAMED = [
    "it's him",
    "maker",
    "mapped",
    "monitor",
    "once_there",
    "Read, Er",
    "reader",
    "shop_owner",
    "taker",
    'a "quoted" TO b',
    "Über role",
  ];

  test("they are read while the file is checked, and nothing in a table's rows is", async () => {
    for (const measure of [false, true]) {
      const checked = await run(
        checkScript("postgres", DESTINATION, "k", { roles: true, measure }),
        {
          NZ_DOWNLOAD: await download(gzipSync(DUMP)),
        },
      );
      expect(checked.code).toBe(0);
      expect(names(checked.stdout).sort()).toEqual([...NAMED].sort());
      expect(checked.stdout).not.toContain("secret");
      // What the check always said is still read from it.
      expect(checkedFormat(checked.stdout)).toBe("sql");
      expect(measured(checked.stdout)?.bytes).toBe(measure ? Buffer.byteLength(DUMP) : undefined);
    }
  });

  test("a dump of many tables prints each name once, and a damaged one still fails", async () => {
    const many = "ALTER TABLE public.t OWNER TO shop_owner;\nCREATE TABLE x();\n".repeat(20_000);
    const script = checkScript("postgres", DESTINATION, "k", { roles: true });
    const whole = gzipSync(many);
    const checked = await run(script, { NZ_DOWNLOAD: await download(whole) });
    expect(checked.stdout).toBe("names shop_owner;\nsql\n");
    const cut = await run(script, { NZ_DOWNLOAD: await download(whole.subarray(0, -30)) });
    expect(cut.code).toBe(11);
  });

  test("a 0.1.x archive's are read with pg_restore", async () => {
    const script = (step: { files?: { name: string; content: string }[] }) =>
      step.files?.find((file) => file.name === "steps.sh")?.content ?? "";
    const step = archiveRolesStep(target("postgres"), DESTINATION, "k");
    const env = { NZ_DOWNLOAD: await download(gzipSync("PGDMP")) };
    const read = await run(script(step), {
      ...env,
      NZ_ARCHIVE_SQL: "GRANT SELECT ON TABLE public.notes TO reporting;",
    });
    expect(read.code).toBe(0);
    expect(names(read.stdout)).toEqual(["reporting"]);
    expect(read.calls).toContain("--schema-only --no-owner --file=-");
    expect((await run(script(step), { ...env, NZ_FAIL_RESTORE: "1" })).code).toBe(15);
  });
});

describe("the free disk is watched during a restore test (spec 53.2)", () => {
  test("it says what is free until there is too little, and ends when it can't tell", async () => {
    // One step of space less at every look.
    await fake(
      "df",
      `n=$(cat "$NZ_STATUS.n" 2>/dev/null || echo 3); echo $((n - 1)) > "$NZ_STATUS.n"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
[ -n "$NZ_NO_DF" ] || echo "/dev/vda1 9000000 1 $((n * 300000)) 5% /scratch"`,
    );
    const watch = await run(watchSpaceScript(512 * 1024 * 1024, 0));
    expect(watch.code).toBe(0);
    expect(watch.stdout).toBe("free 900000\nfree 600000\nfree 300000\n");
    expect(watchedSpace(watch.stdout)).toBe(300_000 * 1024);
    expect(watchedSpace("")).toBeNull();
    expect((await run(watchSpaceScript(1, 0), { NZ_NO_DF: "1" })).code).toBe(3);
  });
});

describe("a libSQL data folder with namespaces (spec 53.2)", () => {
  /** A data folder with these namespaces, and a libSQL that answers each as told. */
  async function counted(namespaces: Record<string, string>): Promise<Run> {
    const data = await mkdtemp(join(dir, "data-"));
    for (const name of Object.keys(namespaces)) {
      await mkdir(join(data, "iku.db", "dbs", name, "wallog"), { recursive: true });
      await writeFile(join(data, "answers"), "", { flag: "a" });
      await writeFile(join(data, `answer-${name}`), namespaces[name] as string);
    }
    await mkdir(join(data, "iku.db", "metastore"), { recursive: true });
    const files = await mkdtemp(join(dir, "files-"));
    const step = countNamespacesStep("tools", target("libsql"), "data");
    for (const file of step.files ?? []) await writeFile(join(files, file.name), file.content);
    // nc: runs the exchange with the server's answer for the request's namespace as its input.
    await fake(
      "nc",
      `name=$(sed -n 's/^Host: \\([^.]*\\)\\.nearzero:.*/\\1/p' "$NZ_STATUS/request" | head -n 1)
cat "$NZ_DATA/answer-$name" | "$4" "$5" >> "$NZ_DATA/sent"`,
    );
    const script = step.files?.find((file) => file.name === "count.sh")?.content ?? "";
    const result = await run(script, { NZ_DATA: data, NZ_FILES: files });
    return { ...result, calls: await readFile(join(data, "sent"), "utf8").catch(() => "") };
  }
  const tables = (count: number) =>
    `HTTP/1.0 200 OK\r\ncontent-type: application/json\r\n\r\n{"baton":null,"results":[{"type":"ok","response":{"type":"execute","result":{"cols":[{"name":"count(*)","decltype":null}],"rows":[[{"type":"integer","value":"${count}"}]],"rows_read":1}}},{"type":"ok"}]}`;

  test("every namespace is asked for its tables, with the credentials only in a file", async () => {
    const result = await counted({ default: tables(2), shop_eu: tables(11), "s-3": tables(0) });
    expect(result.stderr).toBe("Namespaces read: 3.\n");
    expect(result.code).toBe(0);
    expect(countedItems(result.stdout)).toBe(13);
    expect(result.calls).toContain("Host: shop_eu.nearzero:5432\r\nAuthorization: Basic ");
    const step = countNamespacesStep("tools", target("libsql"), "data");
    expect(`${step.argv.join(" ")} ${JSON.stringify(step.env)}`).not.toContain("pw");
  });

  test("a folder libSQL doesn't know is passed over; one it can't read is a failure", async () => {
    const gone = "HTTP/1.0 404 Not Found\r\n\r\n{}";
    const left = await counted({ default: tables(4), old: gone });
    expect(left.code).toBe(0);
    expect(countedItems(left.stdout)).toBe(4);
    expect(left.stderr).toContain("Passed over old");
    const malformed =
      'HTTP/1.0 200 OK\r\n\r\n{"results":[{"type":"error","error":{"message":"database disk image is malformed"}}]}';
    const damaged = await counted({ default: tables(4), shop: malformed });
    expect(damaged.code).toBe(22);
    expect(damaged.stderr).toContain("The namespace shop couldn't be read");
    expect(damaged.stderr).toContain("malformed");
    expect((await counted({ old: gone })).code).toBe(22);
  });
});

describe("loading into the database asked for (R3-45, B1-19)", () => {
  test("Postgres: an SQL dump goes into the named database inside one transaction", async () => {
    const work = await mkdtemp(join(dir, "load-"));
    const loaded = join(work, "loaded");
    const result = await run(
      loadScript(target("postgres", "analytics"), DESTINATION, "k", "sql", "analytics"),
      { NZ_DOWNLOAD: await download(gzipSync("CREATE TABLE x();\n")), NZ_LOADED: loaded },
    );
    expect(result.code).toBe(0);
    // Emptied first, in the same transaction (C2-03).
    expect(await readFile(loaded, "utf8")).toBe(
      `BEGIN;\n${POSTGRES_RESET}CREATE TABLE x();\n\nCOMMIT;\n`,
    );
    expect(result.calls).toContain("--dbname=analytics");
    expect(result.calls).toContain("--set=target=analytics");
  });

  test("Postgres: a file cut short never commits", async () => {
    const work = await mkdtemp(join(dir, "load-"));
    const loaded = join(work, "loaded");
    const whole = gzipSync("INSERT INTO x VALUES (1);\n".repeat(5000));
    const result = await run(loadScript(target("postgres"), DESTINATION, "k", "sql", null), {
      NZ_DOWNLOAD: await download(whole.subarray(0, whole.length / 2)),
      NZ_LOADED: loaded,
    });
    expect(result.code).toBe(11);
    expect(await readFile(loaded, "utf8")).not.toContain("COMMIT;");
  });

  test("Postgres: an archive (0.1.x) goes through pg_restore, clean, if exists, no owner", async () => {
    const work = await mkdtemp(join(dir, "load-"));
    const loaded = join(work, "loaded");
    const archive = Buffer.concat([Buffer.from("PGDMP"), Buffer.alloc(100, 7)]);
    const result = await run(
      loadScript(target("postgres", "shop"), DESTINATION, "k", "pgdump", null),
      { NZ_DOWNLOAD: await download(gzipSync(archive)), NZ_LOADED: loaded },
    );
    expect(result.code).toBe(0);
    // pg_restore writes the archive's SQL, which runs in psql's one transaction after the reset.
    expect(await readFile(loaded, "utf8")).toBe(
      `BEGIN;\n${POSTGRES_RESET}CREATE TABLE from_archive();\n\nCOMMIT;\n`,
    );
    expect(result.calls).toMatch(/pg_restore --clean --if-exists --no-owner --file=-/);
    expect(result.calls).toMatch(/psql .*--dbname=shop/);
    // An archive pg_restore can't read never commits.
    const broken = await run(
      loadScript(target("postgres", "shop"), DESTINATION, "k", "pgdump", null),
      { NZ_DOWNLOAD: await download(gzipSync(archive)), NZ_LOADED: loaded, NZ_FAIL_RESTORE: "1" },
    );
    expect(broken.code).toBe(15);
    expect(broken.stderr).toContain("pg_restore couldn't read the archive, so nothing was changed");
    expect(await readFile(loaded, "utf8")).not.toContain("COMMIT;");
  });

  test("Postgres: a dump that makes the public schema itself still loads after the reset (C2-03)", async () => {
    const work = await mkdtemp(join(dir, "load-"));
    const loaded = join(work, "loaded");
    const dump = "DROP SCHEMA IF EXISTS public;\nCREATE SCHEMA public;\nCREATE TABLE public.x();\n";
    const result = await run(loadScript(target("postgres"), DESTINATION, "k", "sql", null), {
      NZ_DOWNLOAD: await download(gzipSync(dump)),
      NZ_LOADED: loaded,
    });
    expect(result.code).toBe(0);
    expect(await readFile(loaded, "utf8")).toContain(
      "DROP SCHEMA IF EXISTS public;\nCREATE SCHEMA IF NOT EXISTS public;\nCREATE TABLE public.x();\n",
    );
  });

  test("MySQL: the database is made when missing, and the dump's own switches are dropped", async () => {
    const work = await mkdtemp(join(dir, "load-"));
    const loaded = join(work, "loaded");
    const dump = [
      "-- MySQL dump",
      "CREATE DATABASE /*!32312 IF NOT EXISTS*/ `old` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;",
      "",
      "USE `old`;",
      "INSERT INTO `items` VALUES (1,'USE `x`;');",
      "",
    ].join("\n");
    const result = await run(
      loadScript(target("mysql", "analytics"), DESTINATION, "k", "sql", null),
      { NZ_DOWNLOAD: await download(gzipSync(dump)), NZ_LOADED: loaded },
    );
    expect(result.code).toBe(0);
    expect(await readFile(loaded, "utf8")).toBe(
      "-- MySQL dump\n\nINSERT INTO `items` VALUES (1,'USE `x`;');\n",
    );
    expect(result.calls).toContain("--execute=CREATE DATABASE IF NOT EXISTS `analytics`");
    expect(result.calls).toContain("--database=analytics");
  });

  test("MySQL: a new database takes the functions its binary log would refuse, during the load", async () => {
    const dump = await download(gzipSync("CREATE FUNCTION f() RETURNS int RETURN 1;\n"));
    const load = (fresh: boolean, trusted: string) =>
      run(loadScript(target("mysql"), DESTINATION, "k", "sql", "app", { fresh }), {
        NZ_DOWNLOAD: dump,
        NZ_TRUSTED: trusted,
      });
    const settings = (calls: string) =>
      [...calls.matchAll(/(SET GLOBAL \w+ = \d|--database=)/g)].map((match) => match[1]);
    const set = "SET GLOBAL log_bin_trust_function_creators =";
    const loaded = await load(true, "0");
    expect(loaded.code).toBe(0);
    expect(settings(loaded.calls)).toEqual([`${set} 1`, "--database=", `${set} 0`]);
    // It goes off again when the load fails too, and the failure stays what it was.
    const broken = await run(
      loadScript(target("mysql"), DESTINATION, "k", "sql", "app", { fresh: true }),
      { NZ_DOWNLOAD: dump, NZ_TRUSTED: "0", NZ_LOAD_EXIT: "1" },
    );
    expect(broken.code).toBe(14);
    expect(settings(broken.calls)).toEqual([`${set} 1`, "--database=", `${set} 0`]);
    // One that is on already stays as it is, and a live database's settings are never changed.
    expect(settings((await load(true, "1")).calls)).toEqual(["--database="]);
    expect(settings((await load(false, "0")).calls)).toEqual(["--database="]);
  });

  test("MongoDB: the archive goes to mongorestore with --drop and the renamed database", async () => {
    const work = await mkdtemp(join(dir, "load-"));
    const loaded = join(work, "loaded");
    const result = await run(
      loadScript(target("mongodb", "copy"), DESTINATION, "k", "mongodb", "shop"),
      { NZ_DOWNLOAD: await download("archive-bytes"), NZ_LOADED: loaded },
    );
    expect(result.code).toBe(0);
    expect(await readFile(loaded, "utf8")).toBe("archive-bytes");
    expect(result.calls).toContain(
      "--drop --archive --gzip --nsInclude=shop.* --nsFrom=shop.* --nsTo=copy.*",
    );
  });

  test("libSQL: an archive of the data folder unpacks into the data volume", async () => {
    const tar = createTar([
      {
        path: "dbs/default/data",
        type: "file",
        content: new TextEncoder().encode("sqlite-bytes"),
        mode: 0o644,
        uid: 0,
        gid: 0,
      },
    ]);
    const step = unpackFromBucketStep("tools", "lite-data", DESTINATION, "k");
    const out = await mkdtemp(join(dir, "volume-"));
    const script = (step.files?.find((file) => file.name === "steps.sh")?.content ?? "")
      .replace("-C /target", `-C ${out}`)
      .replace("--numeric-owner ", "");
    const result = await run(script, { NZ_DOWNLOAD: await download(gzipSync(tar)) });
    expect(result.code).toBe(0);
    expect(await readFile(join(out, "dbs/default/data"), "utf8")).toBe("sqlite-bytes");
    expect(step.mounts).toEqual([{ source: "lite-data", target: "/target" }]);
  });
});
