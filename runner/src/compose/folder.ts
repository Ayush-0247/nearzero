import { constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { NEARZERO_LABELS } from "@nearzero/shared";
import type { DockerClient } from "../docker/client.ts";
import { linkStaysInside } from "../sources/links.ts";

/**
 * A Compose stack's folder on the server, `<work>/compose/<project>` (spec 07): the service's own
 * folder, where a pasted file runs and a repository is copied to. Containers may write inside it
 * through bind mounts, so every write the runner makes there first makes sure no part of the
 * path is a symbolic link (a container could plant one pointing anywhere on the server).
 *
 * Looking first and writing after leaves a moment in which a running container can swap a folder
 * for a link. So on a server each folder is held open while it is worked in, and reached through
 * what is held and not by its name again (/proc/self/fd): what was looked at is what is written.
 */

export function stackFolder(workDirectory: string, project: string): string {
  return join(workDirectory, "compose", project);
}

/** Folders can be held on Linux, which every server is; elsewhere (development) names do. */
const HOLDS = process.platform === "linux";
/** Linux's O_PATH: a folder to reach things through, held even where its list can't be read. */
const O_PATH = 0o10000000;

/** A real folder that stays the one it was while it is held, whatever its name points to. */
export interface HeldFolder {
  /** Where to work in it: `<path>/<name>` is always in the held folder. */
  path: string;
  /** A folder in it: a link or file in the way is replaced when `make` gives a mode. */
  child(name: string, make: number | null): Promise<HeldFolder | null>;
  close(): Promise<void>;
}

class Held implements HeldFolder {
  readonly #handle: FileHandle;
  readonly path: string;
  constructor(handle: FileHandle) {
    this.#handle = handle;
    this.path = `/proc/self/fd/${handle.fd}`;
  }
  static async open(path: string): Promise<Held> {
    return new Held(await open(path, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW));
  }
  async child(name: string, make: number | null): Promise<HeldFolder | null> {
    const at = join(this.path, name);
    for (let attempt = 0; ; attempt++) {
      try {
        return await Held.open(at);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(code ?? "")) throw error;
        if (make === null) return null;
        if (attempt > 20) throw new Error("A container keeps changing the stack's folder.");
        if (code !== "ENOENT") await unlink(at).catch(gone);
        await mkdir(at, { mode: make }).catch((failed) => {
          if ((failed as NodeJS.ErrnoException).code !== "EEXIST") throw failed;
        });
      }
    }
  }
  close(): Promise<void> {
    return this.#handle.close();
  }
}

class Named implements HeldFolder {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async child(name: string, make: number | null): Promise<HeldFolder | null> {
    const at = join(this.path, name);
    const info = await lstat(at).catch((error) => {
      if (denied(error)) throw error;
      return null;
    });
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      if (make === null) return null;
      if (info) await rm(at, { force: true, recursive: false });
      await mkdir(at, { mode: make });
    }
    return new Named(at);
  }
  async close(): Promise<void> {}
}

function gone(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

function partsOf(relativePath: string): string[] {
  const parts = relativePath.split("/").filter((item) => item !== "" && item !== ".");
  if (parts.includes("..")) throw new Error("A path left the stack's folder.");
  return parts;
}

/**
 * Works in `base/relativePath` with every folder on the way held. With `make` each is made a real
 * folder of that mode, a link or a file in the way removed first; without it, `work` gets null
 * when one isn't a real folder.
 */
async function inFolder<T>(
  base: string,
  relativePath: string,
  make: number | null,
  work: (folder: HeldFolder | null) => Promise<T>,
): Promise<T> {
  let current: HeldFolder = HOLDS ? await Held.open(base) : new Named(base);
  try {
    for (const part of partsOf(relativePath)) {
      const next = await current.child(part, make);
      if (!next) return await work(null);
      await current.close();
      current = next;
    }
    return await work(current);
  } finally {
    await current.close();
  }
}

/**
 * Makes each folder from `base` down to `base/relativePath` a real folder: a symbolic link or a
 * file in the way is removed first. `base` itself must exist.
 */
export async function realFolders(
  base: string,
  relativePath: string,
  mode = 0o755,
): Promise<string> {
  await inFolder(base, relativePath, mode, async () => {});
  return join(base, ...partsOf(relativePath));
}

/** Makes a file that isn't there yet, never through a link, and gives it its exact mode. */
async function makeFile(
  path: string,
  mode: number,
  fill: (handle: FileHandle) => Promise<unknown>,
): Promise<void> {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
  const handle = await open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    await fill(handle);
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

/** Takes away what has a file's name: a link or a file, or a whole folder. */
async function clear(path: string): Promise<void> {
  const info = await lstat(path).catch((error) => {
    if (denied(error)) throw error;
    return null;
  });
  if (info) {
    await rm(path, { force: true, recursive: info.isDirectory() && !info.isSymbolicLink() });
  }
}

/** Writes a file inside the stack's folder, never through a link. */
export async function writeInside(
  base: string,
  relativePath: string,
  content: string,
  mode: number,
): Promise<string> {
  const parent = posix.dirname(relativePath);
  const name = posix.basename(relativePath);
  await inFolder(base, parent, 0o755, async (folder) => {
    const path = join((folder as HeldFolder).path, name);
    await clear(path);
    await makeFile(path, mode, (handle) => handle.writeFile(content));
  });
  return join(base, ...partsOf(parent), name);
}

/**
 * Checks a bind-mount source inside the folder: no part of its path may be a symbolic link.
 * A missing path is made as a folder (as Docker would). Answers a problem, or null.
 */
export async function checkBindPath(base: string, relativePath: string): Promise<string | null> {
  const parts = relativePath.split("/").filter((item) => item !== "" && item !== ".");
  if (parts.includes("..")) return `./${relativePath} leaves the service's folder.`;
  let current: HeldFolder = HOLDS ? await Held.open(base) : new Named(base);
  try {
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index] as string;
      const upTo = parts.slice(0, index + 1).join("/");
      const at = join(current.path, part);
      const info = await lstat(at).catch(() => null);
      if (info?.isSymbolicLink()) {
        return `The bind mount ./${relativePath} goes through a link (./${upTo}), which could point anywhere on the server. Remove the link, then deploy again.`;
      }
      if (info && !info.isDirectory()) {
        return index < parts.length - 1
          ? `The bind mount ./${relativePath} goes through a file (./${upTo}).`
          : null;
      }
      if (!info) await mkdir(at, { mode: 0o755 });
      if (index === parts.length - 1) return null;
      const next = await current.child(part, null);
      if (!next) return `The bind mount ./${relativePath} changed while it was checked.`;
      await current.close();
      current = next;
    }
    return null;
  } finally {
    await current.close();
  }
}

let ownMounts: { Source: string; Destination: string }[] | null = null;

/**
 * A folder of the runner as the Docker Engine sees it. On a server it is the same path; the
 * Nearzero host's runner runs in a container, where the work folder is a mounted volume.
 */
export async function engineView(
  docker: DockerClient,
  containerized: boolean,
  path: string,
): Promise<string> {
  if (!containerized) return path;
  if (!ownMounts) {
    const self = await docker.findContainer(process.env.HOSTNAME ?? hostname());
    // Not a container of this Docker Engine (a server that is itself a container, with the
    // engine beside the runner): the engine sees the runner's own paths.
    ownMounts = self
      ? self.Mounts.map(({ Source, Destination }) => ({ Source, Destination }))
      : [{ Source: "/", Destination: "/" }];
  }
  const mount = ownMounts
    .filter(
      (item) =>
        item.Destination === "/" ||
        path === item.Destination ||
        path.startsWith(`${item.Destination}/`),
    )
    .sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!mount) {
    throw new Error(
      `The runner's work folder (${path}) isn't mounted from the server, so bind mounts in a Compose file can't be used. Mount it, or set NEARZERO_RUNNER_WORK_DIR to a mounted folder.`,
    );
  }
  if (mount.Destination === "/") return path;
  return mount.Source + path.slice(mount.Destination.length);
}

// ---- Removing a folder that containers wrote into

function denied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM" || code === "ENOTEMPTY";
}

/**
 * Removes a folder of the runner's, even after a container took parts of it over (B2-06): a
 * Postgres bind mount makes its folder 999:999 0700, and the Nearzero host's runner is root
 * with every capability dropped, so it can't read that folder to remove it. Then a short-lived
 * container of the runner's own image, with Docker's default rights and no network, empties the
 * folder through a bind mount, and the runner removes what is left. Elsewhere the runner is root
 * with its normal rights and removes it directly.
 */
export async function removeTree(
  docker: DockerClient,
  containerized: boolean,
  path: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
    return;
  } catch (error) {
    if (!containerized || !denied(error)) throw error;
  }
  const self = await docker.findContainer(process.env.HOSTNAME ?? hostname());
  if (!self) {
    throw new Error(`${path} holds files a container made, and the runner can't remove them.`);
  }
  const source = await engineView(docker, containerized, path);
  const name = `nearzero-cleanup-${crypto.randomUUID().slice(0, 12)}`;
  const id = await docker.createContainer(name, {
    Image: self.Image,
    Entrypoint: ["rm"],
    // The mount point itself can't go from inside; its contents can, then the runner removes it.
    Cmd: ["-rf", "/target"],
    User: "0:0",
    Labels: { [NEARZERO_LABELS.managed]: "true" },
    AttachStdin: false,
    OpenStdin: false,
    Tty: false,
    NetworkDisabled: true,
    HostConfig: {
      NetworkMode: "none",
      Mounts: [{ Type: "bind", Source: source, Target: "/target" }],
    },
  });
  try {
    await docker.startContainer(id);
    await docker.waitContainer(id, "not-running", signal);
  } finally {
    await docker.removeContainer(id, { force: true }).catch(() => {});
  }
  await rm(path, { recursive: true, force: true });
}

// ---- Copying a fetched repository into the stack's folder

const MANIFEST = ".nearzero/repository-files.json";

function inside(root: string, path: string): boolean {
  const relativePath = relative(root, path);
  return !isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`);
}

/**
 * Copies the service's fetched repository (`source`) into `<stack>/repo`, overwriting what the
 * repository has and removing files it had at the last copy but no longer has. Files the stack
 * made itself (data in bind mounts) stay. Symbolic links that point outside the repository are
 * left out and named.
 */
export async function syncRepository(
  source: string,
  stack: string,
): Promise<{ files: number; skippedLinks: string[]; skippedFiles: string[] }> {
  const target = await realFolders(stack, "repo");
  const sourceRoot = await realpath(source);
  const copied: string[] = [];
  const skippedLinks: string[] = [];
  // Files in folders a container has taken over (B2-06): the runner can't write there, and
  // what the container keeps in them is its own data.
  const skippedFiles: string[] = [];
  const walk = async (relativeDir: string, folder: HeldFolder) => {
    const entries = await readdir(join(sourceRoot, relativeDir), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const from = join(sourceRoot, rel);
      const to = join(folder.path, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await readlink(from);
        // Followed through every other link (a chain like l1 -> ., l2 -> l1/.. leads out).
        if (link.startsWith("/") || !(await linkStaysInside(sourceRoot, from))) {
          skippedLinks.push(rel);
          continue;
        }
        await clear(to);
        await symlink(link, to);
        copied.push(rel);
      } else if (entry.isDirectory()) {
        let inner: HeldFolder;
        try {
          inner = (await folder.child(entry.name, 0o755)) as HeldFolder;
        } catch (error) {
          if (!denied(error)) throw error;
          skippedFiles.push(`${rel}/`);
          continue;
        }
        try {
          await walk(rel, inner);
        } finally {
          await inner.close();
        }
      } else if (entry.isFile()) {
        try {
          await clear(to);
          await copyInto(from, to);
        } catch (error) {
          if (!denied(error)) throw error;
          skippedFiles.push(rel);
          continue;
        }
        copied.push(rel);
      }
    }
  };
  await inFolder(target, "", 0o755, (folder) => walk("", folder as HeldFolder));
  const previous: string[] = await readInside(stack, MANIFEST, 64 * 1024 * 1024)
    .then((text) => (text === null ? [] : (JSON.parse(text) as string[])))
    .catch(() => []);
  const now = new Set(copied);
  for (const rel of previous) {
    if (now.has(rel) || rel.split("/").includes("..")) continue;
    // Only through real folders: a link planted in a parent could point anywhere.
    await inFolder(target, posix.dirname(rel), null, async (folder) => {
      if (folder) await unlink(join(folder.path, posix.basename(rel)));
    }).catch(() => {});
  }
  await writeInside(stack, MANIFEST, JSON.stringify(copied), 0o600);
  return { files: copied.length, skippedLinks, skippedFiles };
}

/** Copies a file's bytes and mode into a new file, never through a link at its place. */
async function copyInto(from: string, to: string): Promise<void> {
  const source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const mode = (await source.stat()).mode & 0o777;
    await makeFile(to, mode, async (handle) => {
      const buffer = new Uint8Array(256 * 1024);
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) return;
        for (let written = 0; written < bytesRead; ) {
          written += (await handle.write(buffer, written, bytesRead - written, null)).bytesWritten;
        }
      }
    });
  } finally {
    await source.close();
  }
}

/** Reads a text file inside the stack's folder that stays inside `root` after links. */
export async function readInside(
  root: string,
  path: string,
  maxBytes: number,
): Promise<string | null> {
  const handle = await open(join(root, path), constants.O_RDONLY | constants.O_NONBLOCK).catch(
    () => null,
  );
  if (!handle) return null;
  try {
    // Where the file that was opened is, not what its name leads to by now.
    const real = HOLDS
      ? await readlink(`/proc/self/fd/${handle.fd}`)
      : await realpath(join(root, path));
    if (!inside(await realpath(root), real)) return null;
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size > maxBytes) {
      throw new Error(`./${path} is larger than ${Math.round(maxBytes / 1024)} KB.`);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
