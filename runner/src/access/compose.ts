import { posix } from "node:path";
import { NEARZERO_LABELS, PRIVATE_NETWORK } from "@nearzero/shared";
import { resolvePath } from "../sources/links.ts";
import {
  containerProblem,
  type FolderMount,
  imagesProblem,
  isClockFile,
  isUnder,
  keepsProtections,
  networkProblem,
  type Place,
  riskyCapabilities,
  serverFolderOf,
  volumeProblem,
} from "./ours.ts";

/**
 * What a stack asks of the server, judged from the file Docker Compose worked out (spec 65.4):
 * every merge, include, extends and variable is in it already, and Compose then runs that very
 * file. Paths Compose itself reads (builds, env files) must lie in the runner's private copy of
 * the stack's files, which no container can reach; paths containers get must lie in the stack's
 * own folder. Those are written into the file here, so nothing is left to be looked up again.
 */

type Settings = Record<string, unknown>;

export interface StackPlaces {
  /** The private copy of the stack's files, where Compose reads. */
  root: string;
  /** What `root` is in the stack's folder: "repo" for a repository, "" for a pasted file. */
  prefix: string;
  /** The stack's folder as the Docker Engine sees it. */
  engineFolder: string;
}

export interface CheckedStack {
  /** Why it can't run at this level, as what Nearzero would be doing, or null. */
  problem: string | null;
  /** Bind sources in the stack's folder, relative to it, and whether containers may write. */
  binds: { path: string; writable: boolean; service: string }[];
  /** Every volume the stack uses, by its real name. */
  volumes: string[];
}

function object(value: unknown): Settings {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Settings)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
}

function isOn(value: unknown): boolean {
  return value === true || value === "true";
}

/** The network options that stay inside Docker; the others can join a network of the server. */
const NETWORK_OPTIONS = new Set([
  "com.docker.network.driver.mtu",
  "com.docker.network.bridge.enable_icc",
  "com.docker.network.bridge.enable_ip_masquerade",
  "com.docker.network.bridge.host_binding_ipv4",
  "com.docker.network.container_iface_prefix",
]);

const RUNTIMES = new Set(["", "runc", "nvidia", "runsc", "kata", "kata-runtime"]);

const isRemote = (value: string) =>
  /^(https?|ssh|git):\/\/[^/]/i.test(value) ||
  /^(docker-image|target|service):/i.test(value) ||
  value.startsWith("github.com/") ||
  /^git@[^\s/:]+:/.test(value);

/** `path` within `folder`, relative to it, or null when it is somewhere else. */
function within(folder: string, path: string): string | null {
  const clean = posix.normalize(path);
  if (!isUnder(folder, clean)) return null;
  return clean === folder ? "" : clean.slice(folder.length + 1);
}

/** Where a path of the stack's files is in its folder, as the engine sees it; null when outside. */
function toStackFolder(places: StackPlaces, path: string): string | null {
  const own = within(places.engineFolder, path);
  if (own !== null) return own;
  const copied = within(places.root, path);
  if (copied === null) return null;
  return [places.prefix, copied].filter((part) => part !== "").join("/");
}

/** Whether Compose may read this path itself: in the private copy, through no link that leaves. */
async function mayRead(places: StackPlaces, path: string): Promise<boolean> {
  if (within(places.root, path) === null) return false;
  const real = await resolvePath(posix.normalize(path));
  return real !== null && within(places.root, real) !== null;
}

/**
 * What `docker compose config` wrote. It doubles every dollar sign, so that reading the file again
 * gives the same text; here they are single again, or a path would be checked under another name
 * than the one that is then mounted.
 */
export function readModel(text: string): Settings {
  return JSON.parse(text.replaceAll("$$", "$")) as Settings;
}

/** The checked stack as a file Compose reads without looking up any variable in it. */
export function writeModel(model: Settings): string {
  return JSON.stringify(model).replaceAll("$", "$$$$");
}

/** The files a first look says Compose would read for the containers' settings. */
export async function envFilesProblem(
  model: Settings,
  places: StackPlaces,
): Promise<string | null> {
  for (const [name, value] of Object.entries(object(model.services))) {
    const service = object(value);
    for (const key of ["env_file", "label_file"]) {
      for (const entry of list(service[key])) {
        const path = typeof entry === "string" ? entry : object(entry).path;
        if (typeof path === "string" && (await mayRead(places, path))) continue;
        return `read ${String(path)} for ${name}, a file outside the stack's own`;
      }
    }
  }
  return null;
}

async function buildProblem(
  name: string,
  value: unknown,
  model: Settings,
  places: StackPlaces,
): Promise<string | null> {
  const build = object(value);
  const contexts: [string, unknown][] = [
    ["", build.context],
    ...Object.entries(object(build.additional_contexts)),
  ];
  for (const [, context] of contexts) {
    if (typeof context !== "string" || isRemote(context)) continue;
    if (!(await mayRead(places, context))) return `build ${name} from the server's ${context}`;
  }
  const context = String(build.context ?? "");
  if (typeof build.dockerfile === "string" && !isRemote(context)) {
    const file = posix.isAbsolute(build.dockerfile)
      ? build.dockerfile
      : posix.join(context, build.dockerfile);
    if (!(await mayRead(places, file))) return `build ${name} from the server's ${file}`;
  }
  if (isOn(build.privileged) || list(build.entitlements).length > 0) {
    return `build ${name} with extra rights on the server`;
  }
  if (String(build.network ?? "") === "host") return `build ${name} on the server's own network`;
  if (list(build.ssh).length > 0) return `build ${name} with the server's SSH keys`;
  for (const cache of [...list(build.cache_from), ...list(build.cache_to)]) {
    if (/(^|,)\s*type\s*=\s*local\b/i.test(String(cache))) {
      return `build ${name} with a cache in a folder of the server`;
    }
  }
  // A build reads a secret's file itself, so it gets the private copy's, under a name of its own.
  const secrets = object(model.secrets);
  build.secrets = list(build.secrets).map((entry) => {
    const given: Settings = typeof entry === "string" ? { source: entry } : { ...object(entry) };
    const source = String(given.source ?? "");
    const secret = object(secrets[source]);
    if (typeof secret.file !== "string") return given;
    const own = `nearzero-build-${source}`;
    secrets[own] ??= { ...secret, name: own };
    return { ...given, source: own, target: given.target ?? source };
  });
  if ((build.secrets as unknown[]).length === 0) delete build.secrets;
  else model.secrets = secrets;
  return null;
}

function serviceProblem(name: string, service: Settings): string | null {
  if (isOn(service.privileged)) return `run ${name} in privileged mode`;
  if (service.provider !== undefined) return `run a program on the server for ${name}`;
  if (isOn(service.use_api_socket)) return `give ${name} the server's Docker`;
  for (const [key, what] of [
    ["network_mode", "network"],
    ["pid", "processes"],
    ["ipc", "memory"],
    ["uts", "name"],
    ["userns_mode", "users"],
    ["cgroup", "process groups"],
  ] as const) {
    const mode = String(service[key] ?? "");
    if (mode === "host") return `give ${name} the server's own ${what}`;
    if (mode.startsWith("container:")) return `give ${name} another container's ${what}`;
  }
  if (service.cgroup_parent) return `put ${name} in a process group of the server`;
  const added = riskyCapabilities(list(service.cap_add).map(String));
  if (added.length > 0) return `give ${name} extra rights on the server (${added.join(", ")})`;
  if (list(service.devices).length > 0 || list(service.device_cgroup_rules).length > 0) {
    return `give ${name} the server's devices`;
  }
  const weaker = list(service.security_opt)
    .map(String)
    .find((item) => !keepsProtections(item));
  if (weaker) return `turn off a security protection for ${name} (${weaker})`;
  if (list(service.volumes_from).some((item) => String(item).startsWith("container:"))) {
    return `give ${name} another container's files`;
  }
  if (!RUNTIMES.has(String(service.runtime ?? ""))) {
    return `run ${name} with the runtime ${String(service.runtime)}`;
  }
  if (typeof object(service.credential_spec).file === "string") {
    return `give ${name} a credentials file of the server`;
  }
  for (const hook of [...list(service.post_start), ...list(service.pre_stop)]) {
    if (isOn(object(hook).privileged)) return `run a command in ${name} in privileged mode`;
  }
  const options = Object.values(object(object(service.logging).options)).map(String);
  if (options.some((option) => /^unix/i.test(option))) {
    return `send the logs of ${name} into a socket of the server`;
  }
  const labels = object(service.labels);
  if (labels[NEARZERO_LABELS.component] !== undefined)
    return `make ${name} pass for one of its own containers`;
  return null;
}

/**
 * Checks the whole stack and rewrites the paths containers get to where the engine finds them.
 * `model` is changed in place and is what Compose then runs.
 */
export async function checkStack(
  model: Settings,
  places: StackPlaces,
  place: Place,
): Promise<CheckedStack> {
  const binds: CheckedStack["binds"] = [];
  const volumes = new Set<string>();
  const answer = (problem: string | null): CheckedStack => ({
    problem,
    binds,
    volumes: [...volumes],
  });
  if (Object.keys(object(model.models)).length > 0) return answer("run models on the server");
  const early = await envFilesProblem(model, places);
  if (early) return answer(early);

  const declared = object(model.volumes);
  for (const [key, value] of Object.entries(declared)) {
    const volume = object(value);
    const name = String(volume.name ?? key);
    const folder = serverFolderOf({
      Driver: typeof volume.driver === "string" ? volume.driver : undefined,
      Options: object(volume.driver_opts),
    });
    if (folder) return answer(`make the volume ${name}, which opens ${folder}`);
    const problem = await volumeProblem(name, place);
    if (problem) return answer(problem);
    volumes.add(name);
  }
  for (const [key, value] of Object.entries(object(model.networks))) {
    const network = object(value);
    const name = String(network.name ?? key);
    if (!["", "bridge"].includes(String(network.driver ?? ""))) {
      return answer(`make the network ${name} with the driver ${String(network.driver)}`);
    }
    const option = Object.keys(object(network.driver_opts)).find(
      (item) => !NETWORK_OPTIONS.has(item),
    );
    if (option) return answer(`make the network ${name} with the option ${option}`);
    if (name !== PRIVATE_NETWORK) {
      const problem = await networkProblem(name, place);
      if (problem) return answer(problem);
    }
  }

  /** A path containers get: the stack's own, written the way the engine sees it. */
  const bind = (path: string, writable: boolean, service: string): string | null => {
    const relative = toStackFolder(places, path);
    if (relative === null) return null;
    binds.push({ path: relative, writable, service });
    return relative === "" ? places.engineFolder : `${places.engineFolder}/${relative}`;
  };

  for (const [name, value] of Object.entries(object(model.services))) {
    const service = object(value);
    const problem = serviceProblem(name, service);
    if (problem) return answer(problem);
    for (const link of list(service.external_links)) {
      const linked = await containerProblem(String(link).split(":")[0] as string, "use", place);
      if (linked) return answer(linked);
    }
    const mode = String(service.network_mode ?? "");
    if (mode && !mode.startsWith("service:")) {
      const used = await networkProblem(mode, place);
      if (used) return answer(used);
    }
    if (service.build !== undefined && service.build !== null) {
      const building = await buildProblem(name, service.build, model, places);
      if (building) return answer(building);
      const names = [service.image, ...list(object(service.build).tags)];
      const taken = await imagesProblem(
        names.filter((item): item is string => typeof item === "string"),
        place,
      );
      if (taken) return answer(taken);
    }
    for (const entry of list(service.volumes)) {
      const mount = object(entry);
      const type = String(mount.type ?? "");
      const source = typeof mount.source === "string" ? mount.source : "";
      const readOnly = isOn(mount.read_only);
      if (type === "bind") {
        if (isClockFile(source, readOnly)) continue;
        const own = bind(source, !readOnly, name);
        if (own === null) return answer(`mount the server's ${source} into ${name}`);
        mount.source = own;
      } else if (type === "volume") {
        if (source && declared[source] === undefined) {
          return answer(`use ${source}, a volume the file doesn't name`);
        }
      } else if (type !== "tmpfs" && type !== "image") {
        return answer(`give ${name} a mount of the type ${type || "it doesn't say"}`);
      }
    }
    // Only the services Compose picked are in the file, and all of them are to run.
    delete service.profiles;
    delete service.develop;
  }
  for (const kind of ["configs", "secrets"]) {
    for (const [key, value] of Object.entries(object(model[kind]))) {
      const item = object(value);
      if (isOn(item.external)) return answer(`use ${key}, which is kept outside the stack`);
      if (typeof item.file !== "string") continue;
      if (kind === "secrets" && key.startsWith("nearzero-build-")) {
        if (!(await mayRead(places, item.file))) {
          return answer(`read the server's ${item.file} for a build`);
        }
        continue;
      }
      const own = bind(item.file, false, key);
      if (own === null) return answer(`mount the server's ${item.file} into the stack`);
      item.file = own;
    }
  }
  return answer(null);
}

/**
 * A path inside a folder a container can write is one that container can swap for a link to
 * anywhere on the server, which Docker then follows. The mount's own folder is safe: it can't be
 * replaced from inside.
 */
export function swappable(binds: CheckedStack["binds"]): { path: string; by: string } | null {
  for (const bind of binds) {
    const other = binds.find(
      (item) => item.writable && item.path !== bind.path && isInFolder(item.path, bind.path),
    );
    if (other) return { path: bind.path, by: other.service };
  }
  return null;
}

/**
 * The containers there now that don't go with these paths: one that could swap a folder the new
 * ones get, or one whose own folder the new ones could swap. Docker looks a mount's path up again
 * each time a container starts, also when it restarts one by itself.
 */
export function clashing(
  binds: CheckedStack["binds"],
  mounts: readonly FolderMount[],
  engineFolder: string,
): FolderMount[] {
  return mounts.filter((mount) => {
    const at = within(engineFolder, mount.source);
    if (at === null) return false;
    return binds.some(
      (bind) =>
        bind.path !== at &&
        ((mount.writable && isInFolder(at, bind.path)) ||
          (bind.writable && isInFolder(bind.path, at))),
    );
  });
}

function isInFolder(folder: string, path: string): boolean {
  return folder === "" || path.startsWith(`${folder}/`);
}
