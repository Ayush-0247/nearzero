import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import {
  type DataCopied,
  type DataMeasure,
  type MeasuredStack,
  type MeasuredVolume,
  MOVE_LABEL,
  MOVE_PART_BYTES,
  MOVE_SERVICE_LABEL,
  MOVE_TRANSFER_LABEL,
  type MoveCommandKind,
  type MoveEnd,
  type MovePlace,
  moveEndSchema,
  NEARZERO_LABELS,
  type ParsedCommandParams,
} from "@nearzero/shared";
import type { CommandContext } from "../commands.ts";
import {
  engineView,
  readInside,
  realFolders,
  removeTree,
  stackFolder,
  writeInside,
} from "../compose/folder.ts";
import { type DockerClient, DockerError } from "../docker/client.ts";
import { findSelf } from "../docker/self.ts";

/**
 * Copying a service's data to another server through the control plane (spec 55.3). A volume or
 * a stack's folder is read and written through a container that is made and never started, so
 * owners, modes and links are Docker's own to keep, whatever this runner may read itself.
 */

type Handler<K extends MoveCommandKind> = (
  params: ParsedCommandParams<K>,
  context: CommandContext,
) => Promise<unknown>;

/**
 * Where a holder mounts the volume or folder. The archive is read and unpacked one level up, so
 * the mount itself is an entry in it: Docker leaves an archive's "." alone, and an app that
 * doesn't run as root needs the top folder's owner and mode as much as the rest.
 */
const MOUNT = "/data";
/** In a stack's folder: the move that wrote it, so only that move removes it again. */
const STACK_MARK = ".nearzero/move";

interface VolumeDetails {
  Name: string;
  Driver?: string;
  Mountpoint?: string;
  Labels?: Record<string, string> | null;
  Options?: Record<string, string> | null;
}

async function volumeDetails(docker: DockerClient, name: string): Promise<VolumeDetails | null> {
  return (await docker.findVolume(name)) as VolumeDetails | null;
}

/** A volume Docker keeps in its own folder, not on other storage the options name. */
function keptByDocker(volume: VolumeDetails): boolean {
  return (volume.Driver ?? "local") === "local" && Object.keys(volume.Options ?? {}).length === 0;
}

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) !== null;
}

// ---- Sizes and free space

/**
 * How long all of one question's sizes may take, well within the time Nearzero waits for its
 * answer. A volume of millions of files can take longer; its size is then unknown.
 */
const MEASURE_FOR_MS = 4 * 60_000;

/** `du -sk` run as `command`, in bytes; null when it can't tell, or not before `signal` ends it. */
export async function diskUsage(command: string[], signal: AbortSignal): Promise<number | null> {
  if (signal.aborted) return null;
  try {
    const child = Bun.spawn(command, {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      signal,
      killSignal: "SIGKILL",
    });
    const [text] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (signal.aborted) return null;
    // Files that went while it looked make it exit with 1; what it counted still stands.
    const kilobytes = Number(/^(\d+)/.exec(text.trim())?.[1]);
    return Number.isFinite(kilobytes) ? kilobytes * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * The size of a volume or folder from a container of the runner's own image: the Nearzero host's
 * runner is in a container itself and can't read other containers' files.
 */
async function sizeFromContainer(
  context: CommandContext,
  mount: { Type: "volume" | "bind"; Source: string },
  signal: AbortSignal,
): Promise<number | null> {
  if (signal.aborted) return null;
  const { docker } = context;
  const self = await findSelf(docker);
  if (!self) return null;
  const id = await docker.createContainer(`nearzero-measure-${crypto.randomUUID().slice(0, 12)}`, {
    Image: self.Image,
    Entrypoint: ["du"],
    Cmd: ["-sk", MOUNT],
    User: "0:0",
    Labels: { [NEARZERO_LABELS.managed]: "true", [MOVE_TRANSFER_LABEL]: "measure" },
    AttachStdin: false,
    OpenStdin: false,
    Tty: true,
    NetworkDisabled: true,
    HostConfig: { NetworkMode: "none", Mounts: [{ ...mount, Target: MOUNT, ReadOnly: true }] },
  });
  try {
    await docker.startContainer(id);
    await docker.waitContainer(id, "not-running", signal);
    const response = await docker.request("GET", `/containers/${id}/logs`, {
      query: { stdout: true, stderr: false },
    });
    const kilobytes = Number(/(\d+)\s+\/data/.exec(await response.text())?.[1]);
    return Number.isFinite(kilobytes) ? kilobytes * 1024 : null;
  } finally {
    await docker.removeContainer(id, { force: true }).catch(() => {});
  }
}

async function volumeBytes(
  context: CommandContext,
  volume: VolumeDetails,
  signal: AbortSignal,
): Promise<number | null> {
  if (context.containerized) {
    return sizeFromContainer(context, { Type: "volume", Source: volume.Name }, signal).catch(
      () => null,
    );
  }
  return volume.Mountpoint ? diskUsage(["du", "-sk", volume.Mountpoint], signal) : null;
}

async function folderBytes(
  context: CommandContext,
  folder: string,
  signal: AbortSignal,
): Promise<number | null> {
  if (context.containerized) {
    const source = await engineView(context.docker, true, folder).catch(() => null);
    if (!source) return null;
    return sizeFromContainer(context, { Type: "bind", Source: source }, signal).catch(() => null);
  }
  return diskUsage(["du", "-sk", folder], signal);
}

async function freeAt(path: string): Promise<number | null> {
  try {
    const { bavail, bsize } = await statfs(path);
    return Number(bavail) * Number(bsize);
  } catch {
    return null;
  }
}

/** The least of the space where a copy waits (the work folder) and where Docker unpacks it. */
async function freeBytes(context: CommandContext): Promise<number | null> {
  const root = await context.docker
    .json<{ DockerRootDir?: string }>("GET", "/info")
    .then((info) => info.DockerRootDir ?? null)
    .catch(() => null);
  const known = (
    await Promise.all([freeAt(context.workDirectory), root ? freeAt(root) : null])
  ).filter((value): value is number => value !== null);
  return known.length > 0 ? Math.min(...known) : null;
}

/** The move a stack's folder came with. What was copied could have a link in its place. */
async function stackMark(folder: string): Promise<string | null> {
  const text = await readInside(folder, STACK_MARK, 1024).catch(() => null);
  const id = text?.trim() ?? "";
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id : null;
}

const measure: Handler<"data.measure"> = async (params, context): Promise<DataMeasure> => {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(MEASURE_FOR_MS)]);
  const volumes: MeasuredVolume[] = [];
  for (const name of params.volumes) {
    const found = await volumeDetails(context.docker, name);
    volumes.push({
      name,
      exists: found !== null,
      bytes: found && keptByDocker(found) ? await volumeBytes(context, found, signal) : null,
      elsewhere: found !== null && !keptByDocker(found),
      labels: found?.Labels ?? {},
      moveId: found?.Labels?.[MOVE_LABEL] ?? null,
    });
  }
  const stacks: MeasuredStack[] = [];
  for (const project of params.stacks) {
    const folder = stackFolder(context.workDirectory, project);
    const found = await exists(folder);
    stacks.push({
      project,
      exists: found,
      bytes: found ? await folderBytes(context, folder, signal) : null,
      moveId: found ? await stackMark(folder) : null,
    });
  }
  return { volumes, stacks, freeBytes: await freeBytes(context) };
};

// ---- A container that is never started, to read or write through

async function holder(
  context: CommandContext,
  transferId: string,
  moveId: string | null,
  mount: { Type: "volume" | "bind"; Source: string },
  readOnly: boolean,
): Promise<string> {
  const { docker } = context;
  // Any image will do for a container that never runs; the router's is already on the server.
  const image = context.router.settings.image;
  if (!(await docker.imageExists(image))) {
    await docker.pullImage(image);
    await docker.noteBrought?.(image);
  }
  return docker.createContainer(
    `nearzero-move-${transferId.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`,
    {
      Image: image,
      Entrypoint: ["true"],
      Cmd: [],
      Labels: {
        [NEARZERO_LABELS.managed]: "true",
        [MOVE_TRANSFER_LABEL]: transferId,
        ...(moveId ? { [MOVE_LABEL]: moveId } : {}),
      },
      AttachStdin: false,
      OpenStdin: false,
      Tty: false,
      HostConfig: {
        AutoRemove: false,
        NetworkMode: "none",
        Mounts: [{ ...mount, Target: MOUNT, ReadOnly: readOnly }],
      },
    },
  );
}

async function removeHolders(docker: DockerClient, label: string): Promise<void> {
  const list = await docker.json<{ Id: string }[]>("GET", "/containers/json", {
    query: { all: true, filters: JSON.stringify({ label: [label] }) },
  });
  for (const { Id } of list) await docker.removeContainer(Id, { force: true });
}

// ---- Talking to the control plane

/** How long a copy outlasts Nearzero not answering: a restart or an upgrade of it. */
const RETRY_FOR_MS = 10 * 60_000;

const STOPPED = "The move was stopped.";

/**
 * One request of a copy. Nearzero may restart in the middle, or the line may drop, so anything
 * but its own refusal is tried again for a while; every request can safely be repeated.
 */
async function ask(context: CommandContext, path: string, init: RequestInit = {}) {
  const until = Date.now() + RETRY_FOR_MS;
  let delay = 500;
  let said = false;
  for (;;) {
    let failure: string;
    try {
      const response = await context.controlFetch(path, { ...init, signal: context.signal });
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      if (response.status === 404 || response.status === 410) throw new CopyEnded(STOPPED);
      if (response.status < 500 && response.status !== 429 && response.status !== 408) {
        throw new CopyEnded(`Nearzero refused a part of the copy (${response.status}).`);
      }
      failure = `Nearzero answered ${response.status}`;
    } catch (error) {
      if (error instanceof CopyEnded || context.signal.aborted) throw error;
      failure = (error as Error).message;
    }
    if (Date.now() >= until) throw new Error(`The copy lost its connection: ${failure}.`);
    if (!said) context.log.warn("a part of a copy is tried again", { reason: failure });
    said = true;
    await Bun.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
}

class CopyEnded extends Error {}

const pathOf = (transferId: string) => `/api/v1/runner/data-moves/${transferId}`;

// ---- Sending

/** Cuts a stream into pieces of `size` bytes, the last one shorter. */
export async function* piecesOf(
  source: AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<Uint8Array> {
  let held: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of source) {
    let rest = chunk;
    while (length + rest.length >= size) {
      const take = size - length;
      held.push(rest.subarray(0, take));
      yield Buffer.concat(held);
      held = [];
      length = 0;
      rest = rest.subarray(take);
    }
    if (rest.length > 0) {
      // A copy: the stream may use its buffer again.
      held.push(new Uint8Array(rest));
      length += rest.length;
    }
  }
  if (length > 0) yield Buffer.concat(held);
}

/** A tar archive ends in two empty blocks; one that doesn't was cut short on the way. */
const TAR_END = 1024;

/** Counts what passes and remembers whether it ended the way a whole tar archive does. */
export class TarMeter extends Transform {
  bytes = 0;
  /** How many zero bytes in a row it ended with so far. */
  #zeros = 0;

  override _transform(
    chunk: Uint8Array,
    _encoding: BufferEncoding,
    done: (error: Error | null, data?: Uint8Array) => void,
  ): void {
    this.bytes += chunk.length;
    let zeros = 0;
    while (zeros < chunk.length && zeros < TAR_END && chunk[chunk.length - 1 - zeros] === 0) {
      zeros++;
    }
    this.#zeros = zeros === chunk.length ? this.#zeros + zeros : zeros;
    done(null, chunk);
  }

  override _flush(done: (error: Error | null) => void): void {
    done(this.#zeros >= TAR_END ? null : new Error("Reading the data stopped before its end."));
  }
}

async function sourceMount(
  context: CommandContext,
  place: MovePlace,
): Promise<{ Type: "volume" | "bind"; Source: string }> {
  if (place.type === "volume") {
    const found = await volumeDetails(context.docker, place.name);
    if (!found) throw new Error(`The volume ${place.name} isn't on this server any more.`);
    return { Type: "volume", Source: place.name };
  }
  const folder = stackFolder(context.workDirectory, place.project);
  if (!(await exists(folder))) throw new Error("The stack's folder isn't on this server any more.");
  return {
    Type: "bind",
    Source: await engineView(context.docker, context.containerized, folder),
  };
}

const send: Handler<"data.send"> = async (params, context): Promise<DataCopied> => {
  const { docker } = context;
  const mount = await sourceMount(context, params.place);
  const id = await holder(context, params.transferId, null, mount, true);
  const stop = new AbortController();
  const signal = AbortSignal.any([context.signal, stop.signal]);
  try {
    const response = await docker.request("GET", `/containers/${encodeURIComponent(id)}/archive`, {
      query: { path: MOUNT },
      signal,
    });
    if (!response.body) throw new Error("Docker gave no data to read.");
    const meter = new TarMeter();
    const gzip = createGzip({ level: 1 });
    const flow = pipeline(
      Readable.from(response.body as unknown as AsyncIterable<Uint8Array>, { objectMode: false }),
      meter,
      gzip,
      { signal },
    );
    // Its failure also ends the reading below; this one carries the reason.
    let broken: Error | null = null;
    flow.catch((error: Error) => {
      broken = error;
    });
    const hash = createHash("sha256");
    let parts = 0;
    let sentBytes = 0;
    try {
      for await (const part of piecesOf(gzip, MOVE_PART_BYTES)) {
        hash.update(part);
        sentBytes += part.length;
        // Waits here while the receiver has yet to take the earlier parts.
        while ((await ask(context, `${pathOf(params.transferId)}/room/${parts}`)).status !== 204) {
          // Not yet: Nearzero answered so this request didn't stay open too long.
        }
        await ask(context, `${pathOf(params.transferId)}/parts/${parts}`, {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "x-nearzero-read": String(meter.bytes),
          },
          // Plain bytes: the encrypted link to Nearzero takes nothing else.
          body: part as Uint8Array<ArrayBuffer>,
        });
        parts++;
      }
      await flow;
    } catch (error) {
      throw broken ?? error;
    }
    const sha256 = hash.digest("hex");
    const end: MoveEnd = { parts, sizeBytes: sentBytes, sha256 };
    await ask(context, `${pathOf(params.transferId)}/end`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(end),
    });
    return { sentBytes, sha256 };
  } finally {
    stop.abort();
    await docker.removeContainer(id, { force: true }).catch(() => {});
  }
};

// ---- Receiving

/** Where what arrives waits until it is whole; nothing else is ever kept there. */
const waitingFolder = (workDirectory: string) => join(workDirectory, "moves");

/**
 * At the runner's start: what copies left behind when an earlier runner process stopped halfway,
 * the half arrived archives and the containers they were read and written through. What was
 * unpacked stays: the move that made it goes on with it, or takes it away. Returns how many
 * things went.
 */
export async function removeLeftCopies(
  docker: DockerClient,
  workDirectory: string,
): Promise<number> {
  const folder = waitingFolder(workDirectory);
  const files = await readdir(folder).catch(() => [] as string[]);
  for (const file of files) await rm(join(folder, file), { recursive: true, force: true });
  const holders = await docker.listContainers({ labels: [MOVE_TRANSFER_LABEL] });
  for (const { Id } of holders) await docker.removeContainer(Id, { force: true }).catch(() => {});
  return files.length + holders.length;
}

/** Takes the parts in order into `file`; answers once the whole matches what was sent. */
async function takeParts(
  context: CommandContext,
  transferId: string,
  file: string,
): Promise<DataCopied> {
  const hash = createHash("sha256");
  const out = createWriteStream(file, { mode: 0o600 });
  let failed: Error | null = null;
  out.on("error", (error) => {
    failed = error;
  });
  let sentBytes = 0;
  let next = 0;
  try {
    for (;;) {
      if (failed) throw failed;
      const response = await ask(context, `${pathOf(transferId)}/parts/${next}`);
      if (response.status === 204) continue;
      if (response.headers.get("content-type")?.startsWith("application/json")) {
        const end = moveEndSchema.parse(await response.json());
        if (
          end.parts !== next ||
          end.sizeBytes !== sentBytes ||
          end.sha256 !== hash.digest("hex")
        ) {
          throw new Error("What arrived doesn't match what the other server sent.");
        }
        return { sentBytes, sha256: end.sha256 };
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        // Cut off half way: the same part is still there to ask for again.
        if (context.signal.aborted) throw error;
        await Bun.sleep(500);
        continue;
      }
      const expected = Number(response.headers.get("x-nearzero-part-bytes"));
      if (bytes.length !== expected) continue;
      hash.update(bytes);
      sentBytes += bytes.length;
      next++;
      // A failure is kept above, and ends the wait too; a file that is closed never drains.
      if (!out.write(bytes) && !out.destroyed) await once(out, "drain").catch(() => {});
    }
  } finally {
    await new Promise<void>((resolve) => out.end(() => resolve()));
    if (failed) {
      const code = (failed as NodeJS.ErrnoException).code;
      // biome-ignore lint/correctness/noUnsafeFinally: a full disk is the reason, not what followed.
      throw code === "ENOSPC" ? new Error("This server's disk is full.") : failed;
    }
  }
}

async function unpack(
  context: CommandContext,
  transferId: string,
  moveId: string,
  mount: { Type: "volume" | "bind"; Source: string },
  file: string,
): Promise<void> {
  const { docker } = context;
  const id = await holder(context, transferId, moveId, mount, false);
  try {
    // copyUIDGID off: the archive's own owners stay (a database's files keep its user).
    await docker.call("PUT", `/containers/${encodeURIComponent(id)}/archive`, {
      query: { path: "/", noOverwriteDirNonDir: true },
      rawBody: { file, contentType: "application/x-tar" },
      signal: context.signal,
    });
  } finally {
    await docker.removeContainer(id, { force: true }).catch(() => {});
  }
}

const receive: Handler<"data.receive"> = async (params, context): Promise<DataCopied> => {
  const { docker } = context;
  const { place, moveId, serviceId, transferId } = params;
  const waiting = waitingFolder(context.workDirectory);
  await mkdir(waiting, { recursive: true, mode: 0o700 });
  const file = join(waiting, `${transferId}.tar.gz`);
  try {
    const copied = await takeParts(context, transferId, file);
    // What an earlier try of this same move left: its containers first, so nothing holds it.
    await removeHolders(docker, `${MOVE_LABEL}=${moveId}`);
    if (place.type === "volume") {
      const found = await volumeDetails(docker, place.name);
      const ours =
        found?.Labels?.[MOVE_LABEL] === moveId && found.Labels[MOVE_SERVICE_LABEL] === serviceId;
      if (found && !ours) {
        throw new Error(`A volume named ${place.name} is already on this server.`);
      }
      if (found) await docker.removeVolume(place.name, true);
      await docker.createVolume(place.name, {
        ...params.labels,
        [NEARZERO_LABELS.managed]: "true",
        [MOVE_LABEL]: moveId,
        [MOVE_SERVICE_LABEL]: serviceId,
        [MOVE_TRANSFER_LABEL]: transferId,
      });
      try {
        await unpack(context, transferId, moveId, { Type: "volume", Source: place.name }, file);
      } catch (error) {
        const now = await volumeDetails(docker, place.name).catch(() => null);
        if (now?.Labels?.[MOVE_TRANSFER_LABEL] === transferId) {
          await docker.removeVolume(place.name, true).catch(() => {});
        }
        throw error;
      }
      return copied;
    }
    const folder = stackFolder(context.workDirectory, place.project);
    if (await exists(folder)) {
      if ((await stackMark(folder)) !== moveId) {
        throw new Error("A folder for this stack is already on this server.");
      }
      await removeTree(docker, context.containerized, folder, context.signal);
    }
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await realFolders(folder, ".nearzero", 0o700);
    // Written first, so a half unpacked folder is known as this move's.
    await writeInside(folder, STACK_MARK, `${moveId}\n`, 0o600);
    const source = await engineView(docker, context.containerized, folder);
    await unpack(context, transferId, moveId, { Type: "bind", Source: source }, file);
    // The old server's folder may carry an earlier move's mark; this one's stays.
    await writeInside(folder, STACK_MARK, `${moveId}\n`, 0o600);
    return copied;
  } finally {
    await rm(file, { force: true });
  }
};

const forget: Handler<"data.forget"> = async (params, context) => {
  const { docker } = context;
  const label = `${MOVE_LABEL}=${params.moveId}`;
  await removeHolders(docker, label);
  let volumes = 0;
  for (const volume of await docker.listVolumes([label])) {
    try {
      await docker.removeVolume(volume.Name, true);
      volumes++;
    } catch (error) {
      if (!(error instanceof DockerError && error.status === 404)) throw error;
    }
  }
  let stacks = 0;
  for (const project of params.stacks) {
    const folder = stackFolder(context.workDirectory, project);
    if ((await stackMark(folder)) !== params.moveId) continue;
    await removeTree(docker, context.containerized, folder, context.signal);
    stacks++;
  }
  return { volumes, stacks };
};

export const moveHandlers: { [K in MoveCommandKind]: Handler<K> } = {
  "data.measure": measure,
  "data.send": send,
  "data.receive": receive,
  "data.forget": forget,
};
