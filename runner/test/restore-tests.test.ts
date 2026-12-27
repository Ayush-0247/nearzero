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
import { scratchVolumeName } from "../src/backups/helpers.ts";
import { removeLeftTests, testContainerConfig } from "../src/backups/restore-test.ts";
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

describe("a load into a new database keeps its own users (spec 53.4)", () => {
  test("MongoDB: the backup's admin database is left out; over a live one it isn't", () => {
    const into = (keepUsers: boolean) =>
      loadScript(
        target("mongodb", null),
        DESTINATION,
        "shop-db/nightly/2026-12-27T03-00-00.archive.gz",
        "mongodb",
        null,
        { keepUsers },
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
