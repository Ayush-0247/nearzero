import { posix } from "node:path";
import {
  type CommandKind,
  NEARZERO_LABELS,
  type ParsedCommandParams,
  PRIVATE_NETWORK,
  serverAccessRefusal,
} from "@nearzero/shared";
import { stackFolder } from "../compose/folder.ts";
import {
  containerProblem,
  containersProblem,
  isClockFile,
  mountsInside,
  networkProblem,
  type Place,
  projectProblem,
  stacksFolder,
  startProblem,
  volumeProblem,
} from "./ours.ts";

/**
 * The gate every command passes on a server that only lets Nearzero manage apps (spec 65.4).
 * The table has a line for every command there is, so a new one can't be added without saying
 * what this level makes of it. A check answers what Nearzero would be doing on the server
 * ("Nearzero can't …"), or null when the command stays with its apps.
 *
 * Everything is judged here, on the server, from the command and from what Docker says: a control
 * plane in somebody else's hands sends whatever it likes and gets the same answer.
 */

type Rule<K extends CommandKind> =
  | "allowed"
  | { refuse: string }
  | ((params: ParsedCommandParams<K>, place: Place) => Promise<string | null> | string | null);

const ON_THE_SERVER = "run commands on the server itself";
const inside = (id: string, place: Place) => containerProblem(id, "inside", place);
const use = (id: string, place: Place) => containerProblem(id, "use", place);

async function first(...checks: (() => Promise<string | null>)[]): Promise<string | null> {
  for (const check of checks) {
    const problem = await check();
    if (problem) return problem;
  }
  return null;
}

/** Built and copied images carry Nearzero's own names, so none takes the name of another's. */
function imageNames(names: readonly string[]): string | null {
  const other = names.find((name) => !name.startsWith("nearzero/"));
  return other ? `name an image ${other}` : null;
}

function remoteGit(url: string): string | null {
  return /^(https?|ssh|git):\/\/[^/]/i.test(url) || /^[^\s/:@]+@[^\s/:]+:/.test(url)
    ? null
    : "take code from a folder of the server";
}

async function database(
  params: {
    container: string | null;
    dataVolume: string | null;
    rolesFrom?: { container: string } | null;
  },
  place: Place,
): Promise<string | null> {
  return first(
    async () => (params.container ? inside(params.container, place) : null),
    async () => (params.rolesFrom ? inside(params.rolesFrom.container, place) : null),
    async () => (params.dataVolume ? volumeProblem(params.dataVolume, place) : null),
  );
}

/** A stack's folder isn't swapped for another while a container has something in it mounted. */
async function foldersInUse(projects: readonly string[], place: Place): Promise<string | null> {
  if (projects.length === 0) return null;
  const stacks = await stacksFolder(place);
  for (const project of projects) {
    const [mount] = await mountsInside(place.docker, `${stacks}/${project}`);
    if (mount) return `replace the folder of ${project} while ${mount.container} uses it`;
  }
  return null;
}

const RULES: { [K in CommandKind]: Rule<K> } = {
  "system.info": "allowed",

  "image.pull": (params) => (params.ownTag ? imageNames([params.ownTag]) : null),
  // From before app.build; nothing sends it any more.
  "image.build": { refuse: "build from a folder of the server" },
  "image.remove": "allowed",
  "image.list": "allowed",

  "container.create": (params, place) =>
    first(
      async () =>
        params.labels[NEARZERO_LABELS.component] ? "make containers that pass for its own" : null,
      async () => networkProblem(params.network, place),
      async () => {
        for (const mount of params.mounts) {
          if (mount.type === "volume") {
            const problem = await volumeProblem(mount.source, place);
            if (problem) return problem;
          } else if (!isClockFile(mount.source, mount.readOnly)) {
            return `mount the server's ${posix.normalize(mount.source)} into an app`;
          }
        }
        return null;
      },
    ),
  "container.start": (params, place) => startProblem(params.id, place),
  "container.stop": (params, place) => use(params.id, place),
  "container.restart": (params, place) =>
    first(
      () => use(params.id, place),
      () => startProblem(params.id, place),
    ),
  "container.kill": (params, place) => use(params.id, place),
  "container.remove": (params, place) => use(params.id, place),
  "container.inspect": (params, place) => use(params.id, place),
  "container.wait": (params, place) => use(params.id, place),
  "container.logs": (params, place) => use(params.id, place),
  "container.listening": (params, place) => use(params.id, place),
  "container.list": "allowed",
  "container.exec": (params, place) => inside(params.id, place),
  "container.exec-capture": (params, place) => inside(params.id, place),

  "network.ensure": (params) =>
    params.name === PRIVATE_NETWORK ? null : "make networks beside its own",
  "network.connect": (params, place) =>
    first(
      () => networkProblem(params.network, place),
      () => use(params.container, place),
    ),
  "network.remove": { refuse: "remove networks" },

  "volume.create": (params, place) => volumeProblem(params.name, place),
  "volume.remove": (params, place) => volumeProblem(params.name, place),
  "volume.list": "allowed",
  // The containers it may remove aren't Nearzero's, so its handler leaves them all at this level.
  "system.prune": "allowed",

  // From before compose.deploy; nothing sends it any more.
  "compose.up": { refuse: "start a stack without checking it" },
  "compose.down": (params, place) => projectProblem(params.project, place),
  "compose.prepare": (params) =>
    params.repository && params.repository.appKey !== params.project
      ? "use another app's code in a stack"
      : null,
  // What the file asks for is checked by its handler, once Docker Compose has read it.
  "compose.deploy": (params, place) =>
    first(
      () => projectProblem(params.project, place),
      () => networkProblem(params.network?.name, place),
    ),

  "source.git": (params) => remoteGit(params.url),
  "source.archive": "allowed",
  "app.build": (params) => imageNames(params.tags),
  "workdir.remove": "allowed",

  "router.write": "allowed",
  "router.remove": "allowed",
  "router.sync": "allowed",
  "router.files": "allowed",
  "router.file-write": "allowed",
  "router.check-holds": "allowed",
  "router.ensure": "allowed",
  "router-firewall.apply": "allowed",

  "certificates.status": "allowed",
  "certificates.retry": "allowed",
  "certificates.contact": "allowed",
  "certificates.retire": "allowed",
  "certificates.uploads": "allowed",
  "certificates.import": "allowed",
  "dns.apply": "allowed",
  "dns.status": "allowed",

  "backup.test": "allowed",
  "backup.host-key": "allowed",
  "backup.files": "allowed",
  "backup.prune": "allowed",
  "backup.volumes": "allowed",
  "backup.database": database,
  "restore.database": database,
  "restore.new-database": database,
  "restore.test-database": (params, place) => database({ ...params, dataVolume: null }, place),
  "restore.test-volume": "allowed",
  "backup.volume": (params, place) =>
    first(
      () => volumeProblem(params.volume, place),
      () => containersProblem(params.stop, "use", place),
    ),
  "restore.volume": (params, place) =>
    first(
      () => volumeProblem(params.volume, place),
      () => containersProblem(params.allowedContainers, "use", place),
    ),

  "task.check": (params, place) =>
    params.place === "server" || !params.container
      ? ON_THE_SERVER
      : inside(params.container, place),
  "task.run": (params, place) =>
    params.place === "server" || !params.container
      ? ON_THE_SERVER
      : inside(params.container, place),
  "task.stop": (params, place) =>
    params.place === "container" && params.container ? inside(params.container, place) : null,
  // Nearzero's own scripts, which are part of the runner: only which one to run is sent.
  "server.security-updates": "allowed",
  "server.restart": "allowed",

  "access-log.configure": "allowed",
  "access-log.status": "allowed",
  "access-log.read": "allowed",
  "access-log.trim": "allowed",
  "access-log.clear": "allowed",

  "legacy.workload": { refuse: "change what Nearzero 0.1 ran" },
  "ports.wait-free": "allowed",
  "volume.restore": (params, place) => volumeProblem(params.volume, place),

  "data.measure": async (params, place) => {
    for (const name of params.volumes) {
      const problem = await volumeProblem(name, place);
      if (problem) return problem;
    }
    return null;
  },
  "data.send": (params, place) =>
    params.place.type === "volume" ? volumeProblem(params.place.name, place) : null,
  "data.receive": (params, place) =>
    params.place.type === "volume"
      ? volumeProblem(params.place.name, place)
      : foldersInUse([params.place.project], place),
  "data.forget": (params, place) => foldersInUse(params.stacks, place),

  // Published ports and Nearzero's own removal: the runner works out both by itself.
  "firewall.sync": "allowed",
  "server.uninstall": "allowed",
  "site.screenshot": "allowed",
};

/** What a server with "apps" makes of this command: null when it may run. */
export async function appsOnlyProblem<K extends CommandKind>(
  kind: K,
  params: ParsedCommandParams<K>,
  place: Place,
): Promise<string | null> {
  const rule = RULES[kind] as Rule<K>;
  if (rule === "allowed") return null;
  const what = typeof rule === "function" ? await rule(params, place) : rule.refuse;
  return what === null ? null : serverAccessRefusal(what, place.containerized);
}

/** Where a stack's own folder is, for the checks that compare paths in it. */
export function ownStackFolder(place: Place, project: string): string {
  return stackFolder(place.workDirectory, project);
}
