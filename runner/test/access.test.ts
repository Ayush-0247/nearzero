import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandKind, NEARZERO_LABELS } from "@nearzero/shared";
import { pruneOwn } from "../src/access/cleanup.ts";
import { appsOnlyProblem } from "../src/access/gate.ts";
import { accessSource, parseAccess, readAccess, writeAccess } from "../src/access/level.ts";
import { plainImage, serverFolderOf } from "../src/access/ours.ts";
import { forgetGoneStack, forgetLoaded, noteOwn, ownNames } from "../src/access/record.ts";
import { noteRunning, ranBeforeRestart } from "../src/access/running.ts";
import { filesOf, Turns } from "../src/access/turns.ts";
import { type CommandContext, handlerFor } from "../src/commands.ts";
import { type ContainerSummary, DockerClient, DockerError } from "../src/docker/client.ts";
import { findSelf } from "../src/docker/self.ts";
import { allow } from "../src/main.ts";
import { moveHandlers } from "../src/moves/handlers.ts";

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
      ["router.file-write", { name: "own.yml", contents: "" }],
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
        { name: "app-1", labels: {}, mounts, network: "nearzero", ...more },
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
      { host: { DeviceRequests: [{ Driver: "cdi", DeviceIDs: ["example.com/dev=0"] }] } },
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
    // Nor does anything run inside the one that could, nor does a backup start the other again.
    const beside = place([app, writer]);
    expect(await ask("container.exec", { id: "writer", argv: ["id"] }, beside)).toContain(
      "writer, which can swap a folder of app",
    );
    expect(await ask("container.exec", { id: "app", argv: ["id"] }, beside)).toBeNull();
    const backup = (where: ReturnType<typeof place>) =>
      ask("backup.volume", { volume: "none", stop: ["app"] }, where);
    expect(await backup(place([app]))).toBeNull();
    expect(await backup(beside)).toContain("writer can swap");
    expect(
      await ask("restore.volume", { volume: "none", allowedContainers: ["app"] }, beside),
    ).toContain("writer can swap");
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

  test("a stack is somebody's by the runner's own record, not by what a container says", async () => {
    // A container of an app that carries another stack's name, as an image's own label would do.
    const sly = container("sly", {
      labels: { ...MANAGED, "com.docker.compose.project": "blog" },
    });
    const theirs = [{ Name: "blog_data", Labels: { "com.docker.compose.project": "blog" } }];
    // The runner knows its own by now: this container came later.
    await ownNames(place([]).docker, folder);
    for (const kind of ["compose.down", "compose.deploy"] as const) {
      expect(
        await ask(kind, { project: "blog", volumes: true, network: null }, place([sly], theirs)),
      ).toContain("change the stack blog");
    }
    expect(await ask("volume.remove", { name: "blog_data" }, place([sly], theirs))).toContain(
      "a volume it didn't make",
    );
    const create = (given: object) =>
      ask("container.create", { name: "app-1", labels: {}, mounts: [], ...given });
    expect(await create({})).toBeNull();
    expect(await create({ labels: { "com.docker.compose.project": "blog" } })).toContain(
      "pass for a stack's",
    );
    // Docker would find these before, or in the place of, the containers they read like.
    for (const name of ["0123456789ab", "nearzero-buildkit", "nearzero-router"]) {
      expect(await create({ name })).toContain(`make a container named ${name}`);
    }
    // Two letters that ids use as well are still only a name, but not one a command may go by.
    expect(await create({ name: "db" })).toBeNull();
    const db = place([container("db")]);
    for (const kind of ["container.exec", "container.start", "container.stop"] as const) {
      expect(await ask(kind, { id: "db" }, db)).toContain("by the start of its id");
    }
    expect(await create({ network: "db" })).toContain("by the start of its id");
  });

  test("the runner finds its own container by its id, whatever another one is called", async () => {
    const id = `0123456789ab${"c".repeat(52)}`;
    const before = process.env.HOSTNAME;
    process.env.HOSTNAME = "0123456789ab";
    try {
      const all = [
        { Id: "f".repeat(64), Name: "/0123456789ab", Image: "theirs" },
        { Id: id, Name: "/nearzero-runner", Image: "the runner's" },
      ];
      // Docker's own order: the whole id, then a name, then the start of an id.
      const docker = (list: typeof all) =>
        ({
          findContainer: async (wanted: string) =>
            list.find((item) => item.Id === wanted) ??
            list.find((item) => item.Name === `/${wanted}`) ??
            list.find((item) => item.Id.startsWith(wanted)) ??
            null,
          listContainers: async () => list,
        }) as unknown as DockerClient;
      expect((await findSelf(docker(all)))?.Image).toBe("the runner's");
      expect((await findSelf(docker(all.slice(1))))?.Image).toBe("the runner's");
      expect(await findSelf(docker(all.slice(0, 1)))).toBeNull();
      expect(await findSelf(docker([]))).toBeNull();
    } finally {
      if (before === undefined) delete process.env.HOSTNAME;
      else process.env.HOSTNAME = before;
    }
  });

  test("a new version can't put a link where a container has a folder mounted", async () => {
    const repo = join(folder, "compose", "shop", "repo");
    const source = join(folder, "apps", "shop", "source");
    const using = place([
      container("shop-web-1", { mounts: [{ Type: "bind", Source: join(repo, "a", "data") }] }),
    ]);
    const prepare = (where: ReturnType<typeof place>) =>
      ask("compose.prepare", { project: "shop", repository: { appKey: "shop" } }, where);
    await mkdir(join(source, "a", "data"), { recursive: true });
    await symlink("data", join(source, "a", "other"));
    expect(await prepare(using)).toBeNull();
    await rm(join(source, "a", "data"), { recursive: true });
    expect(await prepare(using)).toBeNull();
    await symlink("other/b", join(source, "a", "data"));
    expect(await prepare(using)).toContain("./a/data, a folder shop-web-1 uses");
    expect(await prepare(place([]))).toBeNull();
    // Also when a folder around it is the link.
    await rm(join(source, "a"), { recursive: true });
    await symlink("b", join(source, "a"));
    expect(await prepare(using)).toContain("in the place of ./a,");
  });

  test("only Nearzero's own images are removed or renamed", async () => {
    const images: Record<string, object> = {
      labelled: { RepoTags: ["shop-web:latest"], Config: { Labels: MANAGED } },
      older: { RepoTags: ["nearzero/shop:1"], Config: { Labels: null } },
      theirs: { RepoTags: ["postgres:18"], Config: {} },
      both: { RepoTags: ["nearzero/shop:1", "theirs/app:1"], Config: {} },
      untagged: { RepoTags: [], Config: {} },
    };
    const docker = {
      json: async (_: string, path: string) => {
        const found = images[path.split("/")[2] as string];
        if (!found) throw new DockerError(404, "no such image");
        return found;
      },
    } as unknown as DockerClient;
    const where = { ...place([]), docker };
    for (const [image, fine] of [
      ["labelled", true],
      ["older", true],
      ["gone", true],
      ["theirs", false],
      ["both", false],
      ["untagged", false],
    ] as const) {
      expect((await ask("image.remove", { image, force: true }, where)) === null).toBe(fine);
    }
    const build = (tag: string) => ask("app.build", { tags: [tag] });
    expect(await build("nearzero/shop:1")).toBeNull();
    for (const tag of ["shop:1", "traefik:v3", "nearzero/buildkit:v0.34.1"]) {
      expect(await build(tag)).toContain(`name an image ${tag}`);
    }
  });

  test("a cleanup takes what is Nearzero's and unused, and nothing of anybody else's", async () => {
    const pulled = join(folder, "pulled-images");
    const cache = join(folder, "build-cache");
    await writeFile(pulled, "redis:7\nnode:24\nsha256:old\n");
    await writeFile(cache, "aaaaaaaaaaaaaaaaaaaaaaaaa\nbbbbbbbbbbbbbbbbbbbbbbbbb\n");
    const kept = { ...MANAGED, "dev.nearzero.service": "shop" };
    const images = new Map<string, { tags: string[]; labels: object; size: number }>([
      ["1", { tags: ["nearzero/shop:1"], labels: kept, size: 1 }],
      ["2", { tags: ["nearzero/old:1", "nearzero/old:2"], labels: MANAGED, size: 2 }],
      ["3", { tags: ["nearzero/older:1"], labels: {}, size: 4 }],
      ["4", { tags: [], labels: kept, size: 8 }],
      ["5", { tags: ["redis:7"], labels: {}, size: 16 }],
      ["6", { tags: ["node:24"], labels: {}, size: 32 }],
      ["sha256:old", { tags: [], labels: {}, size: 64 }],
      ["7", { tags: ["theirs/app:1"], labels: {}, size: 128 }],
      ["8", { tags: [], labels: {}, size: 256 }],
      ["9", { tags: ["nearzero/shop:1b", "theirs/copy:1"], labels: {}, size: 512 }],
    ]);
    const records = new Set([
      "aaaaaaaaaaaaaaaaaaaaaaaaa",
      "bbbbbbbbbbbbbbbbbbbbbbbbb",
      "ccccccccccccccccccccccccc",
    ]);
    const find = (name: string) =>
      images.has(name) ? name : [...images].find(([, item]) => item.tags.includes(name))?.[0];
    const docker = {
      listImages: async () =>
        [...images].map(([Id, item]) => ({ Id, RepoTags: item.tags, Labels: item.labels })),
      containersUsing: async (id: string) => (id === "6" ? ["web"] : []),
      removeImage: async (name: string) => void images.delete(find(name) ?? ""),
      json: async (_: string, path: string) => {
        if (path === "/system/df") {
          return { LayersSize: [...images.values()].reduce((sum, item) => sum + item.size, 0) };
        }
        const id = find(decodeURIComponent(path.split("/")[2] as string));
        if (!id) throw new DockerError(404, "no such image");
        return { Id: id, RepoTags: images.get(id)?.tags };
      },
      buildCacheIds: async () => [...records],
      pruneBuildCacheRecord: async (id: string) => {
        if (id.startsWith("b")) return { SpaceReclaimed: 0 };
        records.delete(id);
        return { SpaceReclaimed: 1_000 };
      },
    } as unknown as DockerClient;
    const context = { docker, workDirectory: folder };
    // Only untagged ones, and no build cache: the smallest cleanup there is.
    expect(await pruneOwn(context, { unused: false, buildCache: false })).toBe(8 + 64);
    expect([...images.keys()]).toEqual(["1", "2", "3", "5", "6", "7", "8", "9"]);
    const freed = await pruneOwn(context, {
      unused: true,
      keepLabel: "dev.nearzero.service",
      buildCache: true,
    });
    expect(freed).toBe(2 + 4 + 16 + 1_000);
    expect([...images.keys()]).toEqual(["1", "6", "7", "8", "9"]);
    expect([...records].map((id) => id[0])).toEqual(["b", "c"]);
    // What went is off the records: pulled again by hand, it is somebody else's.
    expect(await readFile(pulled, "utf8")).toBe("node:24\n");
    expect(await readFile(cache, "utf8")).toBe("bbbbbbbbbbbbbbbbbbbbbbbbb\n");
  });

  test("the daily cleanup asks Docker to prune everything only with full access", async () => {
    const pruned: string[] = [];
    const docker = {
      listImages: async () => [],
      json: async () => ({ LayersSize: 0 }),
      buildCacheIds: async () => [],
      pruneImages: async () => {
        pruned.push("images");
        return { SpaceReclaimed: 5 };
      },
      pruneBuildCache: async () => {
        pruned.push("cache");
        return { SpaceReclaimed: 5 };
      },
    };
    const params = { images: "unused", buildCache: true, keepLabel: "a" };
    const run = (access: "apps" | "full") =>
      handlerFor("system.prune")(
        params as never,
        {
          docker,
          access,
          workDirectory: folder,
          path: "/nonexistent",
          signal: new AbortController().signal,
        } as unknown as CommandContext,
      );
    expect(await run("apps")).toEqual({ reclaimedBytes: 0, keepLabel: "a" });
    expect(pruned).toEqual([]);
    expect(await run("full")).toEqual({ reclaimedBytes: 15, keepLabel: "a" });
    expect(pruned).toEqual(["images", "images", "cache"]);
  });

  test("a move's mark is read only inside the stack's folder, and is a move's id or nothing", async () => {
    const mark = join(folder, "compose", "shop", ".nearzero", "move");
    await mkdir(join(mark, ".."), { recursive: true });
    const secret = join(folder, "secret");
    const id = "22222222-3333-4444-8555-666666666666";
    const answer = async () => {
      const said = (await moveHandlers["data.measure"](
        { volumes: [], stacks: ["shop"] } as never,
        {
          docker: { json: async () => ({ DockerRootDir: folder }) },
          workDirectory: folder,
          signal: new AbortController().signal,
        } as unknown as CommandContext,
      )) as { stacks: { moveId: string | null }[] };
      return said.stacks[0]?.moveId ?? null;
    };
    await writeFile(mark, `${id}\n`);
    expect(await answer()).toBe(id);
    await writeFile(mark, "root:x:0:0\n");
    expect(await answer()).toBeNull();
    await rm(mark);
    await writeFile(secret, id);
    await symlink(secret, mark);
    expect(await answer()).toBeNull();
    expect(filesOf("data.measure", { stacks: ["shop"] })).toEqual(["shop"]);
  });

  test("a stack that was taken down leaves no claim on its name and volumes", async () => {
    const theirs = { "com.docker.compose.project": "blog" };
    const volume = (Name: string) => ({ Name, Labels: theirs });
    const before = place([], [volume("blog_kept")]);
    await noteOwn(before.docker, folder, {
      projects: ["blog", "shop"],
      volumes: ["blog_data", "blog_kept"],
    });
    // Its kept volume still says whose it is.
    await forgetGoneStack(before.docker, folder, "blog");
    const names = await ownNames(before.docker, folder);
    expect([...names.projects]).toEqual(["blog", "shop"]);
    expect([...names.volumes]).toEqual(["blog_kept"]);
    await forgetGoneStack(place([]).docker, folder, "blog");
    expect([...names.projects]).toEqual(["shop"]);
    expect([...names.volumes]).toEqual([]);
    // A person's own stack of that name, made afterwards.
    const later = place([container("blog-1", { labels: theirs })], [volume("blog_data")]);
    expect(await ask("compose.down", { project: "blog" }, later)).toContain("blog");
    expect(await ask("volume.remove", { name: "blog_data" }, later)).toContain("blog_data");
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
