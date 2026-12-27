import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  commandParamsSchemas,
  MOVE_LABEL,
  MOVE_SERVICE_LABEL,
  MOVE_TRANSFER_LABEL,
  type MoveEnd,
  type MovePlace,
} from "@nearzero/shared";
import { createLinkCertificate } from "../../apps/control/src/runners/link-certificate.ts";
import type { CommandContext } from "../src/commands.ts";
import type { DockerClient } from "../src/docker/client.ts";
import { linkFetch } from "../src/link/link.ts";
import { silentLog } from "../src/log.ts";
import {
  diskUsage,
  moveHandlers,
  piecesOf,
  removeLeftCopies,
  TarMeter,
} from "../src/moves/handlers.ts";

/**
 * Copying a volume to another server (spec 55.3) with a pretend Docker on each side and a
 * pretend Nearzero between them: what is sent arrives byte for byte through a line that drops,
 * nothing half made stays behind, and nothing that isn't the move's own is touched. Real volumes,
 * with owners and links, are in e2e/moves.
 */

const MOVE = "11111111-1111-4111-8111-111111111111";
const OTHER_MOVE = "22222222-2222-4222-8222-222222222222";
const TRANSFER = "33333333-3333-4333-8333-333333333333";
const SERVICE = "44444444-4444-4444-8444-444444444444";
const OTHER_SERVICE = "55555555-5555-4555-8555-555555555555";

/** Bytes that look like a tar archive's end to the meter: two empty blocks. */
function archive(size: number): Uint8Array {
  const bytes = new Uint8Array(size + 1024);
  for (let n = 0; n < size; n += 65_536) {
    crypto.getRandomValues(bytes.subarray(n, Math.min(size, n + 65_536)));
  }
  if (size > 0) bytes[size - 1] = 1;
  return bytes;
}

class PretendDocker {
  readonly volumes = new Map<string, { labels: Record<string, string>; data: Uint8Array }>();
  readonly containers = new Map<string, { labels: Record<string, string>; volume: string }>();
  /** Bytes after which reading an archive stops, as when the server's Docker restarts. */
  cutAt: number | null = null;
  refuseUnpack = false;

  imageExists = async () => true;
  findVolume = async (name: string) => {
    const found = this.volumes.get(name);
    return found ? { Name: name, Driver: "local", Labels: found.labels, Options: null } : null;
  };
  createVolume = async (name: string, labels: Record<string, string>) => {
    this.volumes.set(name, { labels, data: new Uint8Array() });
  };
  removeVolume = async (name: string) => {
    this.volumes.delete(name);
  };
  listVolumes = async ([label]: string[]) =>
    [...this.volumes]
      .filter(([, { labels }]) => Object.entries(labels).some(([k, v]) => `${k}=${v}` === label))
      .map(([Name]) => ({ Name }));
  createContainer = async (
    name: string,
    config: { Labels: Record<string, string>; HostConfig: { Mounts: { Source: string }[] } },
  ) => {
    this.containers.set(name, {
      labels: config.Labels,
      volume: config.HostConfig.Mounts[0]?.Source ?? "",
    });
    return name;
  };
  removeContainer = async (id: string) => {
    this.containers.delete(id);
  };
  listContainers = async ({ labels: [label] }: { labels: string[] }) =>
    [...this.containers]
      .filter(([, { labels }]) => label && label in labels)
      .map(([Id]) => ({ Id }));
  json = async (_method: string, path: string, options?: { query?: { filters?: string } }) => {
    if (path === "/info") return {};
    const [label] = JSON.parse(options?.query?.filters ?? "{}").label as string[];
    return [...this.containers]
      .filter(([, { labels }]) => Object.entries(labels).some(([k, v]) => `${k}=${v}` === label))
      .map(([Id]) => ({ Id }));
  };
  #ofPath(path: string) {
    const container = this.containers.get(decodeURIComponent(path.split("/")[2] ?? ""));
    const volume = container && this.volumes.get(container.volume);
    if (!volume) throw new Error("no such container");
    return volume;
  }
  request = async (_method: string, path: string) => {
    const data = this.#ofPath(path).data;
    return new Response(this.cutAt === null ? data : data.slice(0, this.cutAt));
  };
  call = async (_method: string, path: string, options: { rawBody: { file: string } }) => {
    if (this.refuseUnpack) throw new Error("no space left on device");
    const packed = new Uint8Array(await Bun.file(options.rawBody.file).arrayBuffer());
    this.#ofPath(path).data = new Uint8Array(gunzipSync(packed));
  };
}

/** Nearzero in between, on a line that may drop requests or their answers. */
class PretendNearzero {
  readonly parts: Uint8Array[] = [];
  end: MoveEnd | null = null;
  over = false;
  spoil = false;
  /** Requests still to fail, before or after they were carried out. */
  drops: ("before" | "after")[] = [];

  fetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    init.signal?.throwIfAborted();
    const drop = this.drops.shift();
    if (drop === "before") return new Response("bad gateway", { status: 502 });
    const answer = await this.#answer(path, init);
    if (drop === "after") throw new Error("The socket connection was closed.");
    return answer;
  };

  async #answer(path: string, init: RequestInit): Promise<Response> {
    if (this.over) return new Response(null, { status: 404 });
    const [, what, given] = /\/(room|parts|end)\/?(\d*)$/.exec(path) ?? [];
    const n = Number(given);
    if (what === "room") return new Response(null, { status: 204 });
    if (what === "end") {
      this.end = JSON.parse(String(init.body)) as MoveEnd;
      return new Response(null, { status: 204 });
    }
    if (init.method === "PUT") {
      const bytes = new Uint8Array(init.body as Uint8Array<ArrayBuffer>);
      if (n === this.parts.length) this.parts.push(bytes);
      return new Response(null, { status: 204 });
    }
    const part = this.parts[n];
    if (part) {
      const bytes = new Uint8Array(part);
      if (this.spoil) bytes[0] = (bytes[0] ?? 0) ^ 1;
      return new Response(bytes, { headers: { "x-nearzero-part-bytes": String(part.length) } });
    }
    if (this.end) return Response.json(this.end);
    await Bun.sleep(5);
    return new Response(null, { status: 204 });
  }
}

let root = "";
let from: PretendDocker;
let to: PretendDocker;
let nearzero: PretendNearzero;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nz-moves-"));
  from = new PretendDocker();
  to = new PretendDocker();
  nearzero = new PretendNearzero();
  reach = (path, init) => nearzero.fetch(path, init);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** How the runners reach Nearzero; a test may put the encrypted link in between. */
let reach: typeof nearzero.fetch;

function context(docker: PretendDocker, name: string, signal = new AbortController().signal) {
  return {
    docker: docker as unknown as DockerClient,
    router: { settings: { image: "router" } },
    workDirectory: join(root, name),
    containerized: false,
    log: silentLog,
    controlFetch: reach,
    signal,
  } as unknown as CommandContext;
}

const PLACE: MovePlace = { type: "volume", name: "web-uploads" };
const send = (signal?: AbortSignal) =>
  moveHandlers["data.send"]({ transferId: TRANSFER, place: PLACE }, context(from, "a", signal));
const receive = (moveId = MOVE, labels: Record<string, string> = {}, serviceId = SERVICE) =>
  moveHandlers["data.receive"](
    commandParamsSchemas["data.receive"].parse({
      transferId: TRANSFER,
      moveId,
      serviceId,
      place: PLACE,
      labels,
    }),
    context(to, "b"),
  );
const both = () => Promise.allSettled([send(), receive()]);
const reason = (result: PromiseSettledResult<unknown> | undefined) =>
  result?.status === "rejected" ? (result.reason as Error).message : null;

describe("a volume on its way", () => {
  test("arrives byte for byte through a line that drops, with its own labels", async () => {
    // More than two parts.
    const data = archive(20 * 1024 * 1024);
    from.volumes.set(PLACE.type === "volume" ? PLACE.name : "", { labels: {}, data });
    nearzero.drops = ["before", "after", "after"];
    const [sent, received] = await Promise.all([
      send(),
      receive(MOVE, { "com.docker.compose.volume": "uploads", [MOVE_LABEL]: OTHER_MOVE }),
    ]);
    expect(received).toEqual(sent);
    expect(nearzero.parts.length).toBe(6);
    const arrived = to.volumes.get("web-uploads");
    expect(Buffer.from(arrived?.data ?? []).equals(Buffer.from(data))).toBe(true);
    expect(arrived?.labels).toEqual({
      "com.docker.compose.volume": "uploads",
      "dev.nearzero.managed": "true",
      [MOVE_LABEL]: MOVE,
      [MOVE_SERVICE_LABEL]: SERVICE,
      [MOVE_TRANSFER_LABEL]: TRANSFER,
    });
    // No container and no archive stays on either side.
    expect(from.containers.size + to.containers.size).toBe(0);
    expect(await readdir(join(root, "b", "moves"))).toEqual([]);
  }, 20_000);

  test("arrives over the encrypted link that servers reach Nearzero by", async () => {
    const certificate = createLinkCertificate(["127.0.0.1"]);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: certificate.certificate, key: certificate.key },
      async fetch(request) {
        const body = new Uint8Array(await request.arrayBuffer());
        const { pathname } = new URL(request.url);
        const text = pathname.endsWith("/end");
        return nearzero.fetch(pathname, {
          method: request.method,
          body: text ? new TextDecoder().decode(body) : body,
        });
      },
    });
    const url = `https://127.0.0.1:${server.port}`;
    const link = linkFetch({ url, fingerprint: certificate.fingerprint });
    reach = (path, init) => link(new URL(path, url), init);
    try {
      const data = archive(9 * 1024 * 1024);
      from.volumes.set("web-uploads", { labels: {}, data });
      const [sent, received] = await Promise.all([send(), receive()]);
      expect(received).toEqual(sent);
      expect(nearzero.parts.length).toBe(3);
      const arrived = to.volumes.get("web-uploads")?.data ?? [];
      expect(Buffer.from(arrived).equals(Buffer.from(data))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("one that was cut short, or changed on the way, isn't unpacked", async () => {
    from.volumes.set("web-uploads", { labels: {}, data: archive(100_000) });
    from.cutAt = 50_000;
    const cut = Promise.allSettled([send()]);
    expect(reason((await cut)[0])).toBe("Reading the data stopped before its end.");
    expect(nearzero.end).toBeNull();

    from.cutAt = null;
    nearzero = new PretendNearzero();
    nearzero.spoil = true;
    expect(reason((await both())[1])).toBe(
      "What arrived doesn't match what the other server sent.",
    );
    expect(to.volumes.size).toBe(0);
    expect(await readdir(join(root, "b", "moves"))).toEqual([]);
  });

  test("a volume that is someone else's stays as it is", async () => {
    from.volumes.set("web-uploads", { labels: {}, data: archive(10) });
    const labels: Record<string, string> = { [MOVE_LABEL]: OTHER_MOVE };
    const theirs = { labels, data: new Uint8Array([1]) };
    to.volumes.set("web-uploads", theirs);
    expect(reason((await both())[1])).toBe("A volume named web-uploads is already on this server.");
    expect(to.volumes.get("web-uploads")).toBe(theirs);

    // Of the same move, but another service's: two old servers may use one name.
    Object.assign(theirs.labels, { [MOVE_LABEL]: MOVE, [MOVE_SERVICE_LABEL]: OTHER_SERVICE });
    nearzero = new PretendNearzero();
    expect(reason((await both())[1])).toBe("A volume named web-uploads is already on this server.");
    expect(to.volumes.get("web-uploads")).toBe(theirs);

    // This service's own, from an earlier try, is made again.
    theirs.labels[MOVE_SERVICE_LABEL] = SERVICE;
    nearzero = new PretendNearzero();
    expect((await both()).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(to.volumes.get("web-uploads")?.data.length).toBe(1034);
  });

  test("unpacking that fails takes the half made volume away", async () => {
    from.volumes.set("web-uploads", { labels: {}, data: archive(10) });
    to.refuseUnpack = true;
    expect(reason((await both())[1])).toBe("no space left on device");
    expect(to.volumes.size).toBe(0);
    expect(to.containers.size).toBe(0);
  });

  test("once Nearzero has ended the copy, both sides stop", async () => {
    from.volumes.set("web-uploads", { labels: {}, data: archive(10) });
    nearzero.over = true;
    const results = await both();
    expect(results.map(reason)).toEqual(["The move was stopped.", "The move was stopped."]);
    expect(from.containers.size + to.volumes.size).toBe(0);
  });
});

test("a copy of many parts adds nothing up on the way", async () => {
  const warnings: string[] = [];
  const note = (warning: Error) => warnings.push(warning.name);
  process.on("warning", note);
  const sha = new Bun.CryptoHasher("sha256");
  for (let n = 0; n < 40; n++) {
    const part = crypto.getRandomValues(new Uint8Array(65_536));
    nearzero.parts.push(part);
    sha.update(part);
  }
  nearzero.end = { parts: 40, sizeBytes: 40 * 65_536, sha256: sha.digest("hex") };
  // The parts aren't an archive, so unpacking them fails; taking them is what counts here.
  await receive().catch(() => {});
  await Bun.sleep(10);
  process.off("warning", note);
  expect(warnings).toEqual([]);
});

test("a runner that starts takes away what copies left half way, and only that", async () => {
  const waiting = join(root, "b", "moves");
  await mkdir(waiting, { recursive: true });
  await writeFile(join(waiting, `${TRANSFER}.tar.gz`), "half of it");
  await writeFile(join(root, "b", "credential"), "kept");
  to.volumes.set("web-uploads", {
    labels: { [MOVE_LABEL]: MOVE, [MOVE_TRANSFER_LABEL]: TRANSFER },
    data: new Uint8Array(),
  });
  // The sender's holder says no move; the app's own container says nothing of the kind.
  to.containers.set("holder", { labels: { [MOVE_TRANSFER_LABEL]: TRANSFER }, volume: "x" });
  to.containers.set("web", { labels: {}, volume: "web-uploads" });
  const docker = to as unknown as DockerClient;
  expect(await removeLeftCopies(docker, join(root, "b"))).toBe(2);
  expect(await readdir(waiting)).toEqual([]);
  expect((await readdir(join(root, "b"))).sort()).toEqual(["credential", "moves"]);
  expect([...to.containers.keys()]).toEqual(["web"]);
  expect(to.volumes.size).toBe(1);
  // A server that never copied anything has nothing to look through.
  expect(await removeLeftCopies(docker, join(root, "a"))).toBe(0);
});

test("a size that takes too long to count is unknown", async () => {
  const stop = AbortSignal.timeout(100);
  const began = Date.now();
  expect(await diskUsage(["sleep", "20"], stop)).toBeNull();
  expect(Date.now() - began).toBeLessThan(5_000);
  expect(await diskUsage(["sh", "-c", "echo 4 /data"], new AbortController().signal)).toBe(4096);
});

test("what an unfinished move left is taken away, and only that", async () => {
  const work = context(to, "b");
  to.volumes.set("web-uploads", { labels: { [MOVE_LABEL]: MOVE }, data: new Uint8Array() });
  to.volumes.set("other", { labels: { [MOVE_LABEL]: OTHER_MOVE }, data: new Uint8Array() });
  to.volumes.set("own", { labels: {}, data: new Uint8Array() });
  to.containers.set("holder", { labels: { [MOVE_LABEL]: MOVE }, volume: "web-uploads" });
  for (const [project, mark] of [
    ["site-a1b2c3", MOVE],
    ["shop-a1b2c3", OTHER_MOVE],
    ["blog-a1b2c3", null],
  ] as const) {
    const folder = join(root, "b", "compose", project);
    await mkdir(join(folder, ".nearzero"), { recursive: true });
    await writeFile(join(folder, "note"), "kept");
    if (mark) await writeFile(join(folder, ".nearzero", "move"), `${mark}\n`);
  }
  expect(
    await moveHandlers["data.forget"](
      { moveId: MOVE, stacks: ["site-a1b2c3", "shop-a1b2c3", "blog-a1b2c3", "gone-a1b2c3"] },
      work,
    ),
  ).toEqual({ volumes: 1, stacks: 1 });
  expect([...to.volumes.keys()]).toEqual(["other", "own"]);
  expect(to.containers.size).toBe(0);
  expect((await readdir(join(root, "b", "compose"))).sort()).toEqual([
    "blog-a1b2c3",
    "shop-a1b2c3",
  ]);
  expect(await readFile(join(root, "b", "compose", "blog-a1b2c3", "note"), "utf8")).toBe("kept");
});

test("a stream is cut into pieces of one size, whatever its chunks were", async () => {
  async function* chunks() {
    // The same buffer again, as a stream may do.
    const buffer = new Uint8Array(5);
    for (let n = 0; n < 5; n++) {
      buffer.fill(n);
      yield buffer;
    }
  }
  const pieces: number[][] = [];
  for await (const piece of piecesOf(chunks(), 8)) pieces.push([...piece]);
  expect(pieces.map((piece) => piece.length)).toEqual([8, 8, 8, 1]);
  expect(pieces.flat()).toEqual([0, 1, 2, 3, 4].flatMap((n) => Array(5).fill(n)));
});

test("an archive is whole only when it ends in two empty blocks, in whatever chunks", async () => {
  const ends = async (sizes: number[], bytes: Uint8Array) => {
    const meter = new TarMeter();
    meter.resume();
    const done = new Promise<string | null>((resolve) => {
      meter.on("error", (error) => resolve(error.message));
      meter.on("end", () => resolve(null));
    });
    let at = 0;
    for (const size of sizes) {
      meter.write(bytes.subarray(at, at + size));
      at += size;
    }
    meter.end();
    return done;
  };
  const whole = archive(700);
  expect(await ends([1724], whole)).toBeNull();
  expect(await ends([600, 200, 500, 424], whole)).toBeNull();
  expect(await ends([700, 1000], whole)).toBe("Reading the data stopped before its end.");
  expect(await ends([300], whole)).toBe("Reading the data stopped before its end.");
});
