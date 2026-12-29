import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandKind, NEARZERO_LABELS } from "@nearzero/shared";
import { appsOnlyProblem } from "../src/access/gate.ts";
import { accessSource, parseAccess, readAccess, writeAccess } from "../src/access/level.ts";
import { plainImage, serverFolderOf } from "../src/access/ours.ts";
import { forgetLoaded, noteOwn, ownNames } from "../src/access/record.ts";
import { noteRunning, ranBeforeRestart } from "../src/access/running.ts";
import { filesOf, Turns } from "../src/access/turns.ts";
import { type ContainerSummary, DockerClient, DockerError } from "../src/docker/client.ts";
import { allow } from "../src/main.ts";

/**
 * What a server lets Nearzero do (spec 65.4): the file that says so, and the gate every command
 * passes on a server that only lets Nearzero manage apps. Commands here come from a control
 * plane in somebody else's hands, so they are whatever would reach the server.
 */

let folder: string;

beforeEach(async () => {
  forgetLoaded();
  folder = await realpath(await mkdtemp(join(tmpdir(), "nz-level-")));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe("the file that says what Nearzero may do", () => {
  test("no file is full access, as every server had; anything unclear is the narrow level", () => {
    expect(readAccess({ given: null, file: join(folder, "none") })).toBe("full");
    expect(parseAccess("full\n")).toBe("full");
    expect(parseAccess("# a note: full\n\n  full  # yes\n")).toBe("full");
    for (const text of [
      "",
      "apps\n",
      "Full\n",
      "full access\n",
      "# full\n",
      "apps\nfull\n",
      "\0",
    ]) {
      expect(parseAccess(text)).toBe("apps");
    }
  });

  test("a file others can write, or a folder in its place, is the narrow level", async () => {
    const file = join(folder, "allowed");
    await writeAccess(file, "full");
    expect(readAccess({ given: null, file })).toBe("full");
    await chmod(file, 0o666);
    expect(readAccess({ given: null, file })).toBe("apps");
    await chmod(file, 0o644);
    expect(readAccess({ given: null, file }, 12_345)).toBe("apps");
    await rm(file);
    await mkdir(file);
    expect(readAccess({ given: null, file })).toBe("apps");
  });

  test("the setting of the Nearzero host's runner wins over the file", async () => {
    const file = join(folder, "allowed");
    await writeAccess(file, "full");
    const env = { NEARZERO_RUNNER_ALLOWED: "apps", NEARZERO_ALLOWED_FILE: file };
    expect(readAccess(accessSource(env))).toBe("apps");
    expect(readAccess(accessSource({ ...env, NEARZERO_RUNNER_ALLOWED: " " }))).toBe("full");
  });

  test("a person changes it on the server", async () => {
    const file = join(folder, "etc", "allowed");
    const source = { given: null, file };
    const said: string[] = [];
    expect(await allow(["apps"], source, (line) => said.push(line))).toBe(0);
    expect(readAccess(source)).toBe("apps");
    expect(await allow([], source, (line) => said.push(line))).toBe(0);
    expect(said.at(-1)).toStartWith("Apps only");
    expect(await allow(["full"], source, (line) => said.push(line))).toBe(0);
    expect(readAccess(source)).toBe("full");
    expect(await readFile(file, "utf8")).toContain("Nearzero reads this file and never changes it");
  });
});

// ---- The gate

const MANAGED = { [NEARZERO_LABELS.managed]: "true" };

function container(name: string, given: Partial<Record<string, unknown>> = {}) {
  return {
    id: name,
    labels: MANAGED as Record<string, string>,
    host: {},
    mounts: [] as { Type: string; Source?: string; Name?: string; RW?: boolean }[],
    state: "running",
    ...given,
  };
}

function place(
  containers: ReturnType<typeof container>[],
  volumes: { Name: string; Labels?: object; Driver?: string; Options?: object }[] = [],
) {
  const docker = {
    inspectContainer: async (id: string) => {
      const found = containers.find((item) => item.id === id);
      if (!found) throw new DockerError(404, "no such container");
      return {
        Id: found.id,
        Name: `/${found.id}`,
        Config: { Labels: found.labels },
        HostConfig: found.host,
        Mounts: found.mounts,
      };
    },
    listContainers: async (options: { labels?: string[] } = {}) =>
      containers
        .filter((item) =>
          (options.labels ?? []).every((label) => {
            const [name, value] = label.split("=") as [string, string | undefined];
            const given = item.labels[name];
            return given !== undefined && (value === undefined || given === value);
          }),
        )
        .map((item) => ({
          Id: item.id,
          Names: [`/${item.id}`],
          Image: "x",
          State: item.state,
          Labels: item.labels,
          Mounts: item.mounts,
        })) as unknown as ContainerSummary[],
    findVolume: async (name: string) => volumes.find((item) => item.Name === name) ?? null,
    listVolumes: async (labels: string[]) =>
      volumes.filter((item) =>
        labels.every((label) => {
          const [name, value] = label.split("=") as [string, string];
          return (item.Labels as Record<string, string> | undefined)?.[name] === value;
        }),
      ),
    findNetwork: async () => null,
    json: async (_: string, __: string, options: { query: { filters: string } }) => {
      const [wanted] = JSON.parse(options.query.filters).volume as [string];
      return containers
        .filter((item) => item.mounts.some((mount) => mount.Name === wanted))
        .map((item) => ({ Labels: item.labels }));
    },
  };
  return { docker: docker as unknown as DockerClient, workDirectory: folder, containerized: false };
}

const ask = (kind: CommandKind, params: unknown, where = place([])) =>
  appsOnlyProblem(kind, params as never, where);

describe("the gate", () => {
  test("commands on the server itself are refused, whatever they are called", async () => {
    for (const [kind, params] of [
      ["task.run", { place: "server", container: null }],
      ["task.run", { place: "container", container: null }],
      ["task.check", { place: "server", container: null }],
      ["image.build", {}],
      ["compose.up", {}],
      ["legacy.workload", {}],
      ["network.remove", {}],
      ["network.ensure", { name: "other" }],
    ] as [CommandKind, unknown][]) {
      const said = await ask(kind, params);
      expect(said).toStartWith("This server only lets Nearzero manage apps, so Nearzero can't ");
      expect(said).toEndWith("sudo /usr/local/bin/nearzero-runner allow full");
    }
    expect(await ask("server.security-updates", { mode: "check" })).toBeNull();
    expect(await ask("server.restart", { step: "restart" })).toBeNull();
  });

  test("a new container gets no folder of the server and no volume of somebody else's", async () => {
    const create = (mounts: unknown[], more: object = {}) =>
      ask(
        "container.create",
        { labels: {}, mounts, network: "nearzero", ...more },
        place(
          [container("else", { labels: {}, mounts: [{ Type: "volume", Name: "theirs" }] })],
          [
            { Name: "ours", Labels: MANAGED },
            { Name: "theirs", Labels: {} },
            { Name: "sly", Labels: MANAGED, Options: { type: "none", o: "bind", device: "/" } },
          ],
        ),
      );
    const bind = (source: string, readOnly = false) => ({ type: "bind", source, readOnly });
    const volume = (source: string) => ({ type: "volume", source, readOnly: false });
    expect(await create([volume("ours"), volume("new"), bind("/etc/localtime", true)])).toBeNull();
    for (const mounts of [
      [bind("/")],
      [bind("/etc/localtime")],
      [bind("/etc/localtime/../shadow", true)],
      [bind(join(folder, "compose", "shop"))],
      [volume("theirs")],
      [volume("sly")],
      [volume("nearzero-postgres-data")],
      [volume("ours"), bind("/var/run/docker.sock")],
    ]) {
      expect(await create(mounts)).not.toBeNull();
    }
    expect(await create([], { network: "host" })).toContain("the server's own network");
    expect(await create([], { network: "container:else" })).toContain("another container's");
    expect(await create([], { labels: { [NEARZERO_LABELS.component]: "runner" } })).toContain(
      "pass for its own",
    );
  });

  test("commands run only inside containers that don't reach the server", async () => {
    const stacks = join(folder, "compose");
    const inside = (given: object) =>
      ask("container.exec", { id: "app", argv: ["id"] }, place([container("app", given)]));
    expect(await inside({})).toBeNull();
    expect(
      await inside({ mounts: [{ Type: "bind", Source: join(stacks, "shop", "data") }] }),
    ).toBeNull();
    for (const given of [
      { labels: {} },
      { labels: { ...MANAGED, [NEARZERO_LABELS.component]: "router" } },
      { host: { Privileged: true } },
      { host: { NetworkMode: "host" } },
      { host: { PidMode: "host" } },
      { host: { PidMode: "container:else" } },
      { host: { IpcMode: "host" } },
      { host: { UsernsMode: "host" } },
      { host: { CapAdd: ["CAP_SYS_ADMIN"] } },
      { host: { CapAdd: ["ALL"] } },
      { host: { Devices: [{}] } },
      { host: { DeviceCgroupRules: ["b *:* rwm"] } },
      { host: { SecurityOpt: ["seccomp=unconfined"] } },
      { host: { SecurityOpt: ["label=disable"] } },
      { host: { VolumesFrom: ["else"] } },
      { mounts: [{ Type: "bind", Source: "/etc" }] },
      { mounts: [{ Type: "bind", Source: `${stacks}/../secret` }] },
      { mounts: [{ Type: "bind", Source: `${stacks}-other` }] },
      { mounts: [{ Type: "volume", Name: "nearzero-runner-state" }] },
    ]) {
      expect(await inside(given)).not.toBeNull();
    }
    // Its state and logs are fine to read: they show nothing of the server.
    expect(
      await ask(
        "container.logs",
        { id: "app" },
        place([container("app", { host: { Privileged: true } })]),
      ),
    ).toBeNull();
    expect(
      await ask("container.stop", { id: "app" }, place([container("app", { labels: {} })])),
    ).toContain("a container it didn't make");
  });

  test("a container isn't started again once its folder leads somewhere else", async () => {
    const stack = join(folder, "compose", "shop");
    await mkdir(join(stack, "all"), { recursive: true });
    const app = container("app", {
      mounts: [{ Type: "bind", Source: join(stack, "all", "data"), RW: true }],
    });
    const start = (others: ReturnType<typeof container>[] = []) =>
      ask("container.start", { id: "app" }, place([app, ...others]));
    expect(await start()).toBeNull();
    const writer = container("writer", {
      mounts: [{ Type: "bind", Source: join(stack, "all"), RW: true }],
    });
    expect(await start([writer])).toContain("writer can swap");
    await symlink("/", join(stack, "all", "data"));
    expect(await start()).toContain("leads somewhere else");
    expect(await ask("container.restart", { id: "app" }, place([app]))).not.toBeNull();
  });

  test("after a restart, what ran before it comes back, somebody else's tunnel too, and nothing else", async () => {
    const theirs = [container("tunnel", { labels: {} }), container("old", { labels: {} })];
    const where = place(theirs);
    const ask1 = (kind: CommandKind, id: string) => ask(kind, { id }, where);
    expect(await ask1("container.start", "tunnel")).toContain("a container it didn't make");
    // Only "tunnel" ran when the server went down.
    await noteRunning(
      { listContainers: async () => [{ Id: "tunnel" }] } as unknown as DockerClient,
      folder,
    );
    expect(await ask1("container.start", "tunnel")).toBeNull();
    expect(await ask1("container.start", "old")).toContain("a container it didn't make");
    for (const kind of ["container.stop", "container.restart", "container.remove"] as const) {
      expect(await ask1(kind, "tunnel")).toContain("a container it didn't make");
    }
    expect(await ranBeforeRestart(folder, "tunnel", Date.now() + 25 * 3_600_000)).toBe(false);
    await rm(join(folder, "running-before-restart.json"));
    expect(await ask1("container.start", "tunnel")).toContain("a container it didn't make");
  });

  test("another person's stack keeps its name and its volumes, also while it is stopped", async () => {
    const theirs = { "com.docker.compose.project": "blog" };
    const deploy = (where: ReturnType<typeof place>) =>
      ask("compose.deploy", { project: "blog", network: null }, where);
    expect(await deploy(place([container("blog-1", { labels: theirs })]))).toContain(
      "change the stack blog",
    );
    expect(await deploy(place([], [{ Name: "blog_data", Labels: theirs }]))).toContain(
      "take the volumes",
    );
    const where = place([], [{ Name: "blog_data", Labels: theirs }]);
    await noteOwn(where.docker, folder, { projects: ["blog"] });
    expect(await deploy(where)).toBeNull();
    // Kept on disk: a runner that starts again still knows.
    forgetLoaded();
    expect((await ownNames(where.docker, folder)).projects.has("blog")).toBe(true);
    expect(
      await ask("compose.prepare", { project: "shop", repository: { appKey: "blog" } }),
    ).toContain("another app's code");
  });

  test("code comes from another machine, never from a folder of the server", async () => {
    for (const url of [
      "https://example.com/a.git",
      "ssh://git@example.com/a",
      "git@example.com:a",
    ]) {
      expect(await ask("source.git", { url })).toBeNull();
    }
    for (const url of ["file:///etc", "/etc", "../x", "ext::sh -c id", "https:///etc", "C:\\x"]) {
      expect(await ask("source.git", { url })).toContain("a folder of the server");
    }
  });

  test("the names of images and volumes", () => {
    for (const name of ["nginx", "docker.io/library/nginx:latest", "library/nginx@sha256:ab"]) {
      expect(plainImage(name)).toBe("nginx:latest");
    }
    expect(plainImage("localhost:5000/a")).toBe("localhost:5000/a:latest");
    expect(
      serverFolderOf({ Options: { type: "tmpfs", device: "tmpfs", o: "size=1m" } }),
    ).toBeNull();
    expect(
      serverFolderOf({ Options: { type: "nfs", o: "addr=nas,rw", device: ":/x" } }),
    ).toBeNull();
    expect(serverFolderOf({ Options: { DEVICE: "/x", O: "BIND" } })).toBe("/x");
  });
});

describe("one command at a time for an app's files", () => {
  test("the same app waits, another doesn't, and a stopped wait lets the next one go", async () => {
    const turns = new Turns();
    const done: string[] = [];
    const first = await turns.take(["shop"]);
    const second = turns.take(["shop"]).then((letGo) => {
      done.push("second");
      return letGo;
    });
    const abort = new AbortController();
    const stopped = turns.take(["shop"], abort.signal).catch((error) => {
      done.push("stopped");
      return error;
    });
    const last = turns.take(["shop", "blog"]).then((letGo) => {
      done.push("last");
      letGo();
    });
    (await turns.take(["api"]))();
    abort.abort(new Error("stop"));
    expect(((await stopped) as Error).message).toBe("stop");
    expect(done).toEqual(["stopped"]);
    first();
    (await second)();
    await last;
    expect(done).toEqual(["stopped", "second", "last"]);
    (await turns.take(["shop"]))();
  });

  test("each command that reads or changes them", () => {
    expect(filesOf("source.git", { appKey: "shop" })).toEqual(["shop"]);
    expect(filesOf("compose.deploy", { project: "shop" })).toEqual(["shop"]);
    expect(filesOf("data.receive", { place: { type: "stack", project: "shop" } })).toEqual([
      "shop",
    ]);
    expect(filesOf("data.receive", { place: { type: "volume", name: "x" } })).toEqual([]);
    expect(filesOf("container.logs", { id: "x" })).toEqual([]);
  });

  test("a container that is being replaced can't be started meanwhile", async () => {
    const docker = new DockerClient({ socketPath: join(folder, "none.sock") } as never);
    const letGo = docker.holdStopped([{ id: "a".repeat(64), name: "shop-web-1" }]);
    for (const id of ["a".repeat(64), "a".repeat(12), "shop-web-1"]) {
      await expect(docker.startContainer(id)).rejects.toThrow("being replaced");
    }
    letGo();
    await expect(docker.startContainer("shop-web-1")).rejects.not.toThrow("being replaced");
  });
});
