import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import {
  BACKUP_TOOLS_IMAGE,
  NEARZERO_LABELS,
  PRIVATE_NETWORK,
  ROUTER_CERTIFICATES_VOLUME,
  STOPPED_CONTAINER_STATES,
} from "@nearzero/shared";
import { BUILDKIT_VOLUME } from "../../tools/pins.ts";
import { engineView } from "../compose/folder.ts";
import { DEFAULT_ROUTER_IMAGE } from "../config.ts";
import {
  type ContainerDetails,
  type ContainerSummary,
  type DockerClient,
  DockerError,
} from "../docker/client.ts";
import { DEFAULT_DNS_IMAGE } from "../domains/runtime.ts";
import { ownNames } from "./record.ts";
import { ranBeforeRestart } from "./running.ts";

/**
 * What on a server is Nearzero's, and what of it reaches the server itself (spec 65.4). Read
 * from Docker each time, never from what the control plane says. Each check answers what Nearzero
 * would be doing, for "Nearzero can't …", or null when it may.
 */

export interface Place {
  docker: DockerClient;
  workDirectory: string;
  containerized: boolean;
}

/** Volumes that hold Nearzero's own data: certificates' keys, its database, the runner's own. */
export const RESERVED_VOLUMES: ReadonlySet<string> = new Set([
  ROUTER_CERTIFICATES_VOLUME,
  BUILDKIT_VOLUME,
  "nearzero-postgres-data",
  "nearzero-runner-state",
  "nearzero-runner-handoff",
  "nearzero-runner-link",
]);

const COMPOSE_PROJECT = "com.docker.compose.project";

/** Docker's default capabilities, and two that stay inside the container's own limits. */
const HARMLESS_CAPABILITIES = new Set([
  "AUDIT_WRITE",
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "MKNOD",
  "NET_BIND_SERVICE",
  "NET_RAW",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
  "SYS_CHROOT",
  // Locking memory (databases, vaults) and lowering its own priority (MySQL).
  "IPC_LOCK",
  "SYS_NICE",
]);

export function riskyCapabilities(added: readonly string[]): string[] {
  return added
    .map((name) => name.toUpperCase().replace(/^CAP_/, ""))
    .filter((name) => !HARMLESS_CAPABILITIES.has(name));
}

/** The one kind of security option that takes nothing away. */
export function keepsProtections(option: string): boolean {
  return /^(no-new-privileges([:=]true)?|apparmor[:=]docker-default|seccomp[:=]builtin)$/.test(
    option.trim(),
  );
}

/** The server's clock settings, read-only: many images ask for them, and they give nothing away. */
export function isClockFile(path: string, readOnly: boolean): boolean {
  return readOnly && /^\/etc\/(localtime|timezone)$/.test(posix.normalize(path));
}

export function isUnder(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);
}

function missing(error: unknown): boolean {
  return error instanceof DockerError && error.status === 404;
}

// ---- Containers

type Labelled = { labels: Record<string, string> | null | undefined };

export function isNearzeros(item: Labelled): boolean {
  return item.labels?.[NEARZERO_LABELS.managed] !== undefined;
}

/** One of Nearzero's own containers (control, database, router, runner, DNS), not an app's. */
function isComponent(item: Labelled): boolean {
  return Boolean(item.labels?.[NEARZERO_LABELS.component]);
}

/** Where the stacks' folders are, as the Docker Engine sees them. */
export async function stacksFolder(place: Place): Promise<string> {
  return engineView(place.docker, place.containerized, `${place.workDirectory}/compose`);
}

/** What in this container reaches the server itself, or null when it only has its own data. */
export async function reachesServer(
  details: ContainerDetails,
  place: Place,
): Promise<string | null> {
  const host = details.HostConfig;
  if (host.Privileged) return "runs in privileged mode";
  const network = host.NetworkMode ?? "";
  if (network === "host") return "uses the server's own network";
  for (const mode of [network, host.PidMode ?? "", host.IpcMode ?? ""]) {
    if (mode === "host") return "shares the server's processes or memory";
  }
  if (host.PidMode?.startsWith("container:") || host.VolumesFrom?.length) {
    return "shares another container's processes or files";
  }
  if (host.UTSMode === "host" || host.UsernsMode === "host" || host.CgroupnsMode === "host") {
    return "uses the server's own namespaces";
  }
  if (riskyCapabilities(host.CapAdd ?? []).length > 0) return "has extra rights on the server";
  if ((host.Devices?.length ?? 0) > 0 || (host.DeviceCgroupRules?.length ?? 0) > 0) {
    return "uses the server's devices";
  }
  if ((host.SecurityOpt ?? []).some((option) => !keepsProtections(option))) {
    return "has a security protection turned off";
  }
  let stacks: string | null = null;
  for (const mount of details.Mounts ?? []) {
    if (mount.Type === "bind") {
      if (isClockFile(mount.Source, mount.RW === false)) continue;
      stacks ??= await stacksFolder(place);
      if (isUnder(stacks, posix.normalize(mount.Source))) continue;
      return `has the server's ${mount.Source} mounted`;
    }
    if (mount.Type === "volume" && mount.Name) {
      if (RESERVED_VOLUMES.has(mount.Name)) return "has Nearzero's own data mounted";
      const volume = await findVolume(place.docker, mount.Name);
      if (volume && serverFolderOf(volume) !== null) return "has a folder of the server mounted";
    }
  }
  return null;
}

/**
 * Whether a container may be worked with: `use` for its state and output, `inside` for running
 * commands in it, which reach whatever it reaches. One that is gone passes, and the command
 * itself says so.
 */
export async function containerProblem(
  id: string,
  what: "use" | "inside",
  place: Place,
): Promise<string | null> {
  let details: ContainerDetails;
  try {
    details = await place.docker.inspectContainer(id);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const item = { labels: details.Config.Labels };
  const name = details.Name.replace(/^\//, "") || id.slice(0, 12);
  if (isComponent(item)) {
    return what === "use" ? null : "run commands in its own containers";
  }
  if (!isNearzeros(item)) return `use ${name}, a container it didn't make`;
  if (what === "use") return null;
  const reach = await reachesServer(details, place);
  return reach ? `run commands in ${name}, which ${reach}` : null;
}

export async function containersProblem(
  ids: readonly string[],
  what: "use" | "inside",
  place: Place,
): Promise<string | null> {
  for (const id of ids) {
    const problem = await containerProblem(id, what, place);
    if (problem) return problem;
  }
  return null;
}

/** Whether a Compose project's name is free or Nearzero's: never another stack on the server. */
export async function projectProblem(project: string, place: Place): Promise<string | null> {
  const containers = await place.docker.listContainers({
    all: true,
    labels: [`${COMPOSE_PROJECT}=${project}`],
  });
  const other = containers.find(
    (item) => !isNearzeros({ labels: item.Labels }) || isComponent({ labels: item.Labels }),
  );
  if (other) return `change the stack ${project}, which it didn't make`;
  if (containers.length > 0) return null;
  // Nothing runs under that name: a volume left by somebody else's stack still has it.
  const own = await ownNames(place.docker, place.workDirectory);
  if (own.projects.has(project)) return null;
  const [left] = await place.docker.listVolumes([`${COMPOSE_PROJECT}=${project}`]);
  return left ? `take the volumes of the stack ${project}, which it didn't make` : null;
}

// ---- Images

/** One name for one image: `nginx`, `docker.io/library/nginx:latest` and `nginx@…` are the same. */
export function plainImage(reference: string): string {
  const name = reference.trim().replace(/@.*$/, "");
  const short = name.replace(/^(index\.)?docker\.io\//, "").replace(/^library\//, "");
  return /:[^/]+$/.test(short) ? short : `${short}:latest`;
}

/** Images Nearzero runs for its own work on a server. */
const OWN_IMAGES = [DEFAULT_ROUTER_IMAGE, DEFAULT_DNS_IMAGE, BACKUP_TOOLS_IMAGE].map(
  (name) => plainImage(name).split(":")[0] as string,
);

/**
 * Whether a build may give its image one of these names: not one that Nearzero itself or other
 * software on the server runs, which would start the new image in its place next time.
 */
export async function imagesProblem(
  names: readonly string[],
  place: Place,
): Promise<string | null> {
  const wanted = new Set(names.map(plainImage));
  for (const name of wanted) {
    const repository = name.replace(/:[^/]*$/, "");
    if (OWN_IMAGES.includes(repository) || repository.startsWith("ghcr.io/nearzerohq/")) {
      return `build an image named ${name}, which it runs itself`;
    }
  }
  if (wanted.size === 0) return null;
  for (const item of await place.docker.listContainers({ all: true })) {
    if (isNearzeros({ labels: item.Labels }) && !isComponent({ labels: item.Labels })) continue;
    const used = plainImage(item.Image);
    if (!wanted.has(used)) continue;
    // A stack's own containers from before Nearzero labelled them.
    const project = item.Labels?.[COMPOSE_PROJECT];
    if (project && (await ownNames(place.docker, place.workDirectory)).projects.has(project)) {
      continue;
    }
    const container = (item.Names[0] ?? item.Id.slice(0, 12)).replace(/^\//, "");
    return `build an image named ${used}, which ${container} runs`;
  }
  return null;
}

// ---- Volumes

export interface VolumeDetails {
  Name: string;
  Driver?: string;
  Options?: Record<string, string> | null;
  Labels?: Record<string, string> | null;
}

export async function findVolume(
  docker: DockerClient,
  name: string,
): Promise<VolumeDetails | null> {
  return (await docker.findVolume(name)) as VolumeDetails | null;
}

/** Storage kinds a volume may name: they reach another machine or memory, never this disk. */
const REMOTE_STORAGE = new Set(["nfs", "nfs4", "cifs", "smb3", "tmpfs"]);

/**
 * Why a volume's options could open a folder or disk of the server, or null when they can't:
 * the local driver with a device mounts whatever that names, another driver does what it likes.
 */
export function serverFolderOf(volume: {
  Driver?: string | undefined;
  Options?: Record<string, unknown> | null | undefined;
}): string | null {
  if ((volume.Driver || "local") !== "local") return `the volume driver ${volume.Driver}`;
  const options = Object.fromEntries(
    Object.entries(volume.Options ?? {}).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
  if (options.device === undefined && options.o === undefined && options.type === undefined) {
    return null;
  }
  const flags = (options.o ?? "").split(",").map((flag) => flag.trim().toLowerCase());
  if (
    REMOTE_STORAGE.has((options.type ?? "").toLowerCase()) &&
    !flags.some((flag) => /bind/.test(flag))
  )
    return null;
  return options.device || "a folder of the server";
}

/** The containers that have the volume, running or not. */
async function usersOf(docker: DockerClient, volume: string): Promise<ContainerSummary[]> {
  return docker.json<ContainerSummary[]>("GET", "/containers/json", {
    query: { all: true, filters: JSON.stringify({ volume: [volume] }) },
  });
}

/**
 * Whether a volume is an app's own: made by Nearzero, not there yet, or (one from before Nearzero
 * labelled them) mounted only in Nearzero's containers.
 */
export async function volumeProblem(name: string, place: Place): Promise<string | null> {
  if (RESERVED_VOLUMES.has(name)) return "use the volumes that hold its own keys and data";
  const volume = await findVolume(place.docker, name);
  if (!volume) return null;
  const folder = serverFolderOf(volume);
  if (folder) return `use the volume ${name}, which opens ${folder}`;
  if (isNearzeros({ labels: volume.Labels })) return null;
  const own = await ownNames(place.docker, place.workDirectory);
  if (own.volumes.has(name)) return null;
  const project = volume.Labels?.[COMPOSE_PROJECT];
  if (project && own.projects.has(project)) return null;
  const users = await usersOf(place.docker, name);
  const ours =
    users.length > 0 &&
    users.every(
      (item) => isNearzeros({ labels: item.Labels }) && !isComponent({ labels: item.Labels }),
    );
  return ours ? null : `use ${name}, a volume it didn't make`;
}

// ---- Networks

export async function networkProblem(
  name: string | undefined,
  place: Place,
): Promise<string | null> {
  if (!name || ["none", "bridge", "default", PRIVATE_NETWORK].includes(name)) return null;
  if (name === "host") return "put an app on the server's own network";
  if (name.startsWith("container:")) return "put an app in another container's network";
  const network = (await place.docker.findNetwork(name)) as {
    Labels?: Record<string, string> | null;
  } | null;
  if (!network) return null;
  const project = network.Labels?.[COMPOSE_PROJECT];
  if (project && (await projectProblem(project, place)) === null) return null;
  return `use ${name}, a network it didn't make`;
}

// ---- Stacks' folders

export interface FolderMount {
  id: string;
  container: string;
  /** The Compose project the container belongs to, or null. */
  project: string | null;
  /** Its service in that project, or null. */
  service: string | null;
  running: boolean;
  /** As the Docker Engine sees it. */
  source: string;
  writable: boolean;
}

/**
 * Whether starting this container would mount something of the server through a stack's folder:
 * Docker looks a mount's path up again at every start, so a container that can write a folder
 * around it could have put a link to anywhere in its place meanwhile.
 */
export async function startProblem(id: string, place: Place): Promise<string | null> {
  let details: ContainerDetails;
  try {
    details = await place.docker.inspectContainer(id);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const used = await containerProblem(id, "use", place);
  // Somebody else's comes back only after a restart that stopped it.
  if (used) return (await ranBeforeRestart(place.workDirectory, details.Id)) ? null : used;
  const binds = (details.Mounts ?? []).filter(
    (mount) => mount.Type === "bind" && !isClockFile(mount.Source, mount.RW === false),
  );
  if (binds.length === 0) return null;
  const stacks = await stacksFolder(place);
  const others = await mountsInside(place.docker, stacks);
  for (const bind of binds) {
    const source = posix.normalize(bind.Source);
    // One from before this level, or made by hand: it starts as it always has, and running
    // commands in it is what `inside` refuses.
    if (!isUnder(stacks, source)) continue;
    const writer = others.find(
      (mount) => mount.writable && mount.source !== source && isUnder(mount.source, source),
    );
    if (writer) {
      return `start ${details.Name.replace(/^\//, "")} with a folder that ${writer.container} can swap for the server's files`;
    }
    const own = `${place.workDirectory}/compose/${source.slice(stacks.length + 1)}`;
    if (await throughLink(`${place.workDirectory}/compose`, own)) {
      return `start ${details.Name.replace(/^\//, "")} with a folder that leads somewhere else`;
    }
  }
  return null;
}

/** Whether any part of `path` below `root` is a symbolic link. */
async function throughLink(root: string, path: string): Promise<boolean> {
  let at = root;
  for (const part of path.slice(root.length + 1).split("/")) {
    at = posix.join(at, part);
    const info = await lstat(at).catch(() => null);
    if (!info) return false;
    if (info.isSymbolicLink()) return true;
  }
  return false;
}

/** Every mount, in any container, of something inside this folder (as the engine sees it). */
export async function mountsInside(docker: DockerClient, folder: string): Promise<FolderMount[]> {
  const out: FolderMount[] = [];
  for (const item of await docker.listContainers({ all: true })) {
    for (const mount of item.Mounts ?? []) {
      if (mount.Type !== "bind" || !mount.Source) continue;
      const source = posix.normalize(mount.Source);
      if (!isUnder(folder, source)) continue;
      out.push({
        id: item.Id,
        project: item.Labels?.[COMPOSE_PROJECT] ?? null,
        service: item.Labels?.["com.docker.compose.service"] ?? null,
        container: (item.Names[0] ?? item.Id.slice(0, 12)).replace(/^\//, ""),
        running: !STOPPED_CONTAINER_STATES.includes(item.State),
        source,
        writable: mount.RW !== false,
      });
    }
  }
  return out;
}
