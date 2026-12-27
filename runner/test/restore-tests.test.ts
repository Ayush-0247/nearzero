import { describe, expect, test } from "bun:test";
import type { DatabaseBackupKind } from "@nearzero/shared";
import { BACKUP_HELPER_LABEL, isBackupHelper, RESTORE_TEST_LABEL } from "@nearzero/shared";
import {
  checkedFormat,
  countedItems,
  countStep,
  type DatabaseTarget,
  databaseSecrets,
  loadScript,
  measured,
  rolesFrom,
  rolesQueryStep,
  rolesSql,
  rolesStep,
} from "../src/backups/database-steps.ts";
import { namedRoles } from "../src/backups/dump-roles.ts";
import { scratchVolumeName } from "../src/backups/helpers.ts";
import {
  notItsFault,
  removeLeftTests,
  saysDiskFull,
  testCommand,
  testContainerConfig,
  whileWatchingDisk,
} from "../src/backups/restore-test.ts";
import { bringRoles } from "../src/backups/work.ts";
import type { DockerClient } from "../src/docker/client.ts";

/**
 * Restore tests and new databases on the server (spec 53.2 to 53.4): what a check measures, how
 * the live database's roles are carried over without their passwords, how a load keeps the new
 * database's own users, and what a stopped test leaves behind being cleared away. The scripts
 * themselves are run in backup-scripts.test.ts.
 */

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
    password: "p@ss/word",
    rootPassword: "root",
  };
}

describe("what a check measured (spec 53.2)", () => {
  test("the unpacked size, an archive's files, and the format after it", () => {
    expect(measured("unpacked 50331648\nsql\n")).toEqual({ bytes: 50331648, files: null });
    // `wc -c` pads its number on some systems.
    expect(measured("unpacked    1234\nsql\n")).toEqual({ bytes: 1234, files: null });
    expect(measured("unpacked 4096 3\ntar\n")).toEqual({ bytes: 4096, files: 3 });
    expect(measured("unpacked \nsql\n")).toBeNull();
    expect(measured("sql\n")).toBeNull();
    expect(checkedFormat("unpacked 4096 3\ntar\n")).toBe("tar");
    expect(checkedFormat("unpacked 4096 3\n")).toBeNull();
  });

  test("a count is the last line, and nothing else is read as one", () => {
    expect(countedItems("12\n")).toBe(12);
    expect(countedItems("a notice\n 0 \n")).toBe(0);
    expect(countedItems("")).toBeNull();
    expect(countedItems("ERROR: 3 things\n")).toBeNull();
  });
});

describe("counting what was loaded", () => {
  test("no password is on a command line, and each kind counts its own", () => {
    for (const kind of ["postgres", "mysql", "mariadb", "mongodb"] as const) {
      const step = countStep(target(kind));
      const line = step.argv.join(" ");
      expect(line).not.toContain("p@ss/word");
      expect(line).not.toContain("root");
      expect(step.captureStdout).toBe(true);
    }
    const mongo = countStep(target("mongodb")).files?.[0]?.content ?? "";
    expect(mongo).toContain(encodeURIComponent("p@ss/word"));
    expect(mongo).toContain('"admin", "config", "local"');
    // A name can't end the text it is in.
    const odd = countStep(target("mysql", "it's\\here")).argv.join(" ");
    expect(odd).toContain("table_schema = 'itshere'");
  });
});

describe("the live Postgres's roles in a new one (spec 53.3)", () => {
  const hex = (name: string) => Buffer.from(name, "utf8").toString("hex");

  test("names travel in hex, so none is read as SQL, and none may sign in", () => {
    const nasty = `x'; DROP ROLE app; --`;
    const listed = `${hex("app")}\n${hex("Über role")}\n${hex(nasty)}\n\nnot hex\nabc\n`;
    const roles = rolesFrom(listed);
    expect(roles).toEqual([hex("app"), hex("Über role"), hex(nasty)]);
    const sql = rolesSql(roles);
    expect(sql).not.toContain("DROP ROLE");
    expect(sql).toContain("NOLOGIN");
    expect(sql).toContain("IF NOT EXISTS");
    expect(sql).not.toContain("PASSWORD");
  });

  test("the live database is only read, and no password is on a command line", () => {
    const read = rolesQueryStep(target("postgres"));
    expect(read.argv.join(" ")).toContain("--command=SELECT ");
    expect(read.argv.join(" ")).not.toContain("p@ss/word");
    // rolpassword is never asked for.
    expect(read.argv.join(" ")).not.toContain("rolpassword");
    const write = rolesStep(target("postgres"), [hex("app")]);
    expect(write.argv.join(" ")).not.toContain("p@ss/word");
    expect(write.files?.find((file) => file.name === "roles.sql")?.content).toContain(hex("app"));
    expect(databaseSecrets(target("postgres"))).toContain("p@ss/word");
  });
});

/** Docker's framing of one piece of standard output. */
function frameOf(text: string): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(text);
  const framed = new Uint8Array(8 + bytes.length);
  framed[0] = 1;
  new DataView(framed.buffer).setUint32(4, bytes.length);
  framed.set(bytes, 8);
  return framed;
}

/**
 * A pretend engine that runs helpers: each is known by its files, and `behave` says what it
 * prints and how it ends, or answers null for one that goes on until it is killed.
 */
function helpersEngine(
  behave: (files: string, argv: string[]) => { out?: string; exitCode: number } | null,
) {
  interface Helper {
    argv: string[];
    files: string;
    over: ReturnType<typeof Promise.withResolvers<{ StatusCode: number }>>;
  }
  const helpers = new Map<string, Helper>();
  const of = (path: string) => helpers.get(path.split("/")[2] ?? "") as Helper;
  const docker = {
    async imageExists() {
      return true;
    },
    async createContainer(name: string, config: { Entrypoint: string[]; Cmd: string[] }) {
      const argv = [...(config.Entrypoint ?? []), ...(config.Cmd ?? [])];
      helpers.set(name, { argv, files: "", over: Promise.withResolvers() });
      return name;
    },
    async putArchive(id: string, _path: string, tar: Uint8Array) {
      (helpers.get(id) as Helper).files = new TextDecoder().decode(tar);
    },
    async startContainer(id: string) {
      const helper = helpers.get(id) as Helper;
      const ended = behave(helper.files, helper.argv);
      if (ended) helper.over.resolve({ StatusCode: ended.exitCode });
    },
    async request(_method: string, path: string) {
      const helper = of(path);
      const said = behave(helper.files, helper.argv)?.out;
      return new Response(said ? frameOf(said) : new Uint8Array());
    },
    async waitContainer(id: string) {
      return (helpers.get(id) as Helper).over.promise;
    },
    async call(_method: string, path: string) {
      if (path.endsWith("/kill")) of(path).over.resolve({ StatusCode: 137 });
    },
    async removeContainer(id: string) {
      removed.push(id);
    },
    async inspectContainer() {
      throw new Error("No such container");
    },
  };
  const removed: string[] = [];
  return { docker: docker as unknown as DockerClient, started: helpers, removed };
}

describe("the roles a backup names (spec 53.3)", () => {
  const hex = (name: string) => Buffer.from(name, "utf8").toString("hex");
  const RUN = "11111111-2222-4333-8444-555555555555";

  test("lists, quotes and the words that aren't names", () => {
    const read = (text: string) =>
      namedRoles(`names ${text}\n`).map((item) => Buffer.from(item, "hex").toString("utf8"));
    expect(read('app, "Read, Er" ,Reports WITH GRANT OPTION;')).toEqual([
      "Read, Er",
      "app",
      "reports",
    ]);
    expect(read("PUBLIC;")).toEqual([]);
    expect(read("CURRENT_USER;")).toEqual([]);
    expect(read("pg_monitor, monitor;")).toEqual(["monitor"]);
    expect(read("DEFAULT;")).toEqual([]);
    expect(read(`"x'; DROP ROLE app; --";`)).toEqual([`x'; DROP ROLE app; --`]);
    // Longer than a Postgres name can be: not one.
    expect(read(`"${"é".repeat(40)}";`)).toEqual([]);
    expect(namedRoles("GRANT a TO b;\nsql\n")).toEqual([]);
  });

  test("they are made though the live database can't be asked, or there is none", async () => {
    for (const live of [null, { container: "gone", user: "app", password: "pw12", port: 5432 }]) {
      let made = "";
      let log = "";
      const { docker } = helpersEngine((files) => {
        if (files.includes("CREATE ROLE")) made = files;
        return { exitCode: 0 };
      });
      await bringRoles(
        {
          docker,
          runId: RUN,
          signal: new AbortController().signal,
          secrets: [],
          out: (text) => {
            log += text;
          },
        },
        target("postgres"),
        {
          toolsImage: "tools",
          scratch: "scratch",
          destination: DESTINATION,
          key: "k",
          format: "sql",
          checked: "names shop_owner;\nnames reporting, PUBLIC;\nunpacked 100\nsql\n",
        },
        live,
      );
      expect(made).toContain(`'${hex("shop_owner")}'`);
      expect(made).toContain(`'${hex("reporting")}'`);
      expect(log.includes("so only the roles the backup names are made")).toBe(live !== null);
    }
  });
});

describe("a test never fills the server's disk (spec 53.2)", () => {
  const context = (docker: DockerClient, signal = new AbortController().signal) => ({
    docker,
    runId: "11111111-2222-4333-8444-555555555555",
    signal,
    secrets: [],
    out: () => {},
  });
  /** A load that goes on until it is stopped, as a helper's would. */
  const forever = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("The load failed.")));
    });

  test("too little space stops the load, and that is never the backup's fault", async () => {
    const { docker, removed, started } = helpersEngine(() => ({
      out: "free 900000\nfree 400000\n",
      exitCode: 0,
    }));
    const work = whileWatchingDisk(context(docker), "tools", "scratch", ({ signal }) =>
      forever(signal),
    );
    const error = await work.catch((caught: Error) => caught);
    expect((error as Error).message).toBe("The server's disk was filling up, so the test stopped.");
    expect(removed).toEqual([...started.keys()]);
  });

  test("a disk that can't be watched stops it too", async () => {
    const { docker } = helpersEngine(() => ({ exitCode: 3 }));
    await expect(
      whileWatchingDisk(context(docker), "tools", "scratch", ({ signal }) => forever(signal)),
    ).rejects.toThrow("couldn't be watched");
  });

  test("the least space seen is known to a load that fails, and the watch ends with it", async () => {
    const { docker, removed } = helpersEngine(() => null);
    // The watch has said two readings and goes on.
    const watching = Object.assign(Object.create(docker as object), {
      request: async () => new Response(frameOf("free 900000\nfree 700000\nfree 80")),
    }) as DockerClient;
    let lowest: number | null = null;
    await expect(
      whileWatchingDisk(context(watching), "tools", "scratch", async (watched, disk) => {
        while (disk.lowest === null) await Bun.sleep(5);
        lowest = disk.lowest;
        expect(disk.full).toBe(false);
        watched.out("psql: ERROR:  could not extend file: No space left ");
        watched.out("on device\n");
        expect(disk.full).toBe(true);
        throw new Error("The load failed.");
      }),
    ).rejects.toThrow("The load failed.");
    expect(lowest as number | null).toBe(700_000 * 1024);
    expect(removed).toHaveLength(1);
  });

  test("a cancel stops both", async () => {
    const { docker, removed } = helpersEngine(() => null);
    const cancel = new AbortController();
    const work = whileWatchingDisk(
      context(docker, cancel.signal),
      "tools",
      "scratch",
      ({ signal }) => forever(signal),
    );
    setTimeout(() => cancel.abort(), 20);
    await expect(work).rejects.toThrow("The load failed.");
    expect(removed).toHaveLength(1);
  });

  test("a load that failed for want of room isn't a bad backup, though there is room again", async () => {
    const docker = {
      findContainer: async () => ({ State: { Running: true, OOMKilled: false } }),
      call: async () => {
        throw new Error("nothing more to ask");
      },
    } as unknown as DockerClient;
    const why = (lowest: number | null, full = false) =>
      notItsFault({ docker }, "db", { lowest, full }, 512 * 1024 * 1024);
    const filled = "The server's disk filled up while the backup was loading.";
    expect(await why(100 * 1024 * 1024)).toBe(filled);
    expect(await why(5 * 1024 ** 3, true)).toBe(filled);
    expect(await why(5 * 1024 ** 3)).toBeNull();
    expect(await why(null)).toBeNull();
  });

  test("only an error of the database's says the disk was full, not a row beside it", () => {
    expect(saysDiskFull('ERROR:  could not extend file "x": No space left on device')).toBe(true);
    expect(saysDiskFull("ERROR 3 (HY000): Error writing (OS errno 28 - No space left)")).toBe(true);
    expect(saysDiskFull("CONTEXT:  COPY logs, line 3: no space left on device")).toBe(false);
    expect(saysDiskFull("ERROR:  syntax error\nLINE 1: no space left on device")).toBe(false);
  });
});

describe("a load into a new database keeps its own users (spec 53.4)", () => {
  test("MongoDB: the backup's admin database is left out; over a live one it isn't", () => {
    const into = (fresh: boolean) =>
      loadScript(
        target("mongodb", null),
        DESTINATION,
        "shop-db/nightly/2026-12-27T03-00-00.archive.gz",
        "mongodb",
        null,
        { fresh },
      );
    expect(into(true)).toContain("--nsExclude=admin.*");
    expect(into(false)).not.toContain("--nsExclude=admin.*");
  });
});

describe("the second database (spec 53.2)", () => {
  const config = testContainerConfig("11111111-2222-4333-8444-555555555555", "sha256:live", {
    env: { POSTGRES_PASSWORD: "x" },
    mountPath: "/var/lib/postgresql",
    memoryBytes: 512,
  });

  test("it is never the live service, though it runs the service's own image", () => {
    const labels = config.Labels as Record<string, string>;
    // Docker gives a container its image's labels; only its own, empty ones override them.
    expect(labels["dev.nearzero.service"]).toBe("");
    expect(labels["dev.nearzero.deployment"]).toBe("");
    expect(isBackupHelper(labels)).toBe(true);
    expect(isBackupHelper({ "dev.nearzero.service": "an app's id" })).toBe(false);
  });

  test("it is on a network of its own, publishes nothing and has a memory limit", () => {
    const host = config.HostConfig as Record<string, unknown>;
    expect(host.NetworkMode).toBe("nearzero-restore-test-11111111-2222-4333-8444-555555555555");
    expect(host).not.toHaveProperty("PortBindings");
    expect(host).toMatchObject({ Memory: 512, MemorySwap: 512, RestartPolicy: { Name: "no" } });
  });
});

describe("how the second database is started (spec 53.2)", () => {
  test("MySQL writes no binary log, and a libSQL data folder opens every namespace", () => {
    expect(testCommand("mysql", "sql", ["mysqld"])).toEqual(["mysqld", "--skip-log-bin"]);
    expect(testCommand("mariadb", "sql", ["mariadbd"])).toEqual(["mariadbd", "--skip-log-bin"]);
    expect(testCommand("libsql", "tar", ["/bin/sqld"])).toEqual([
      "/bin/sqld",
      "--enable-namespaces",
    ]);
    // Everything else starts as its image does, an unusual image of MySQL included.
    expect(testCommand("libsql", "sql", ["/bin/sqld"])).toBeNull();
    expect(testCommand("mysql", "sql", ["/opt/start.sh"])).toBeNull();
    expect(testCommand("mysql", "sql", [])).toBeNull();
    expect(testCommand("postgres", "sql", ["postgres"])).toBeNull();
    const params = { env: {}, mountPath: "/var/lib/mysql", memoryBytes: 1 };
    const own = testContainerConfig("r", "mysql:8", params, ["mysqld", "--skip-log-bin"]);
    expect(own.Cmd).toEqual(["mysqld", "--skip-log-bin"]);
    expect(testContainerConfig("r", "mysql:8", params)).not.toHaveProperty("Cmd");
  });
});

describe("what a stopped test left behind (spec 53.2)", () => {
  const RUN = "11111111-2222-4333-8444-555555555555";

  function engine() {
    const removed: string[] = [];
    let failures = 1;
    const docker = {
      async listContainers({ labels }: { labels: string[] }) {
        if (labels[0] === RESTORE_TEST_LABEL) return [];
        return labels[0] === `${BACKUP_HELPER_LABEL}=${RUN}` ? [{ Id: "helper" }] : [];
      },
      async listVolumes() {
        // One of them has a label that isn't a run's id: it is never used in a name.
        return [
          { Name: "a", Labels: { [RESTORE_TEST_LABEL]: RUN } },
          { Name: "b", Labels: { [RESTORE_TEST_LABEL]: "../data" } },
          { Name: "shop-data", Labels: null },
        ];
      },
      async listNetworks() {
        return [{ Name: "n", Labels: { [RESTORE_TEST_LABEL]: RUN } }];
      },
      async removeContainer(name: string) {
        removed.push(`container ${name}`);
        if (name !== "helper") throw Object.assign(new Error("No such container"), { status: 404 });
      },
      async removeNetwork(name: string) {
        // Docker is still letting go of the container's end.
        if (failures-- > 0) throw Object.assign(new Error("has active endpoints"), { status: 403 });
        removed.push(`network ${name}`);
      },
      async removeVolume(name: string) {
        removed.push(`volume ${name}`);
      },
    };
    return { docker: docker as unknown as DockerClient, removed };
  }

  test("its database, network, data, helpers and scratch space go; nothing else does", async () => {
    const { docker, removed } = engine();
    expect(await removeLeftTests(docker)).toBe(1);
    expect(removed.sort()).toEqual(
      [
        "container helper",
        `container nearzero-restore-test-${RUN}`,
        `network nearzero-restore-test-${RUN}`,
        `volume nearzero-restore-test-${RUN}`,
        `volume ${scratchVolumeName(RUN)}`,
      ].sort(),
    );
    expect(removed.join(" ")).not.toContain("shop-data");
  });
});
