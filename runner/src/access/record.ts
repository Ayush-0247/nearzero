import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NEARZERO_LABELS } from "@nearzero/shared";
import type { DockerClient } from "../docker/client.ts";

/**
 * Which stacks and volumes on this server are Nearzero's (spec 65.4). Docker alone can't always
 * tell: a volume Compose made carries only its project's name, and once its containers are gone
 * nothing says who made it, so another person's stopped stack would look the same as an app's.
 *
 * The runner keeps the names in its own folder, which only root reads. The first time, it takes
 * what Nearzero's containers use and the stacks it has folders for; from then on each stack it
 * starts and each volume it gives an app is added, whatever the server's level, so narrowing the
 * level later finds the record complete.
 */

const FILE = "own.json";
const COMPOSE_PROJECT = "com.docker.compose.project";

interface Names {
  projects: Set<string>;
  volumes: Set<string>;
}

const loaded = new Map<string, Promise<Names>>();
const writing = new Map<string, Promise<void>>();

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

async function firstTime(docker: DockerClient, workDirectory: string): Promise<Names> {
  const projects = new Set<string>();
  const volumes = new Set<string>();
  for (const entry of await readdir(join(workDirectory, "compose"), { withFileTypes: true }).catch(
    () => [],
  )) {
    if (entry.isDirectory()) projects.add(entry.name);
  }
  const containers = await docker.listContainers({ all: true, labels: [NEARZERO_LABELS.managed] });
  for (const item of containers) {
    if (item.Labels?.[NEARZERO_LABELS.component]) continue;
    const project = item.Labels?.[COMPOSE_PROJECT];
    if (project) projects.add(project);
    for (const mount of item.Mounts ?? []) {
      if (mount.Type === "volume" && mount.Name) volumes.add(mount.Name);
    }
  }
  return { projects, volumes };
}

async function save(workDirectory: string, names: Names): Promise<void> {
  // One write after the other, each with everything known by then.
  const before = writing.get(workDirectory) ?? Promise.resolve();
  const next = before
    .catch(() => {})
    .then(async () => {
      const path = join(workDirectory, FILE);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const text = JSON.stringify({
        projects: [...names.projects].sort(),
        volumes: [...names.volumes].sort(),
      });
      await writeFile(`${path}.new`, `${text}\n`, { mode: 0o600 });
      await rename(`${path}.new`, path);
    });
  writing.set(workDirectory, next);
  await next;
}

export function ownNames(docker: DockerClient, workDirectory: string): Promise<Names> {
  const known = loaded.get(workDirectory);
  if (known) return known;
  const reading = (async () => {
    const text = await readFile(join(workDirectory, FILE), "utf8").catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (text !== null) {
      const found = JSON.parse(text) as Record<string, unknown>;
      return {
        projects: new Set(strings(found.projects)),
        volumes: new Set(strings(found.volumes)),
      };
    }
    const names = await firstTime(docker, workDirectory);
    await save(workDirectory, names);
    return names;
  })();
  loaded.set(workDirectory, reading);
  // A failure isn't kept: the next command reads it again.
  reading.catch(() => loaded.delete(workDirectory));
  return reading;
}

/** Adds what an app was just given. A failure never fails the command that gave it. */
export async function noteOwn(
  docker: DockerClient,
  workDirectory: string,
  made: { projects?: readonly string[]; volumes?: readonly string[] },
): Promise<void> {
  try {
    const names = await ownNames(docker, workDirectory);
    const before = names.projects.size + names.volumes.size;
    for (const name of made.projects ?? []) names.projects.add(name);
    for (const name of made.volumes ?? []) names.volumes.add(name);
    if (names.projects.size + names.volumes.size !== before) await save(workDirectory, names);
  } catch {
    // Docker or the disk isn't answering: the volume's containers still say whose it is.
  }
}

export async function forgetOwnVolume(
  docker: DockerClient,
  workDirectory: string,
  name: string,
): Promise<void> {
  try {
    const names = await ownNames(docker, workDirectory);
    if (names.volumes.delete(name)) await save(workDirectory, names);
  } catch {
    // Kept a little longer: only a name nobody uses.
  }
}

/**
 * After a stack is taken down: its volumes that are gone aren't Nearzero's any more, and neither
 * is its name once nothing of it is left. Somebody who later uses the same name by hand keeps
 * what they made.
 */
export async function forgetGoneStack(
  docker: DockerClient,
  workDirectory: string,
  project: string,
): Promise<void> {
  try {
    const names = await ownNames(docker, workDirectory);
    let changed = false;
    for (const name of [...names.volumes]) {
      if ((await docker.findVolume(name)) === null) {
        names.volumes.delete(name);
        changed = true;
      }
    }
    const label = `${COMPOSE_PROJECT}=${project}`;
    const left =
      (await docker.listContainers({ all: true, labels: [label] })).length +
      (await docker.listVolumes([label])).length;
    if (left === 0 && names.projects.delete(project)) changed = true;
    if (changed) await save(workDirectory, names);
  } catch {
    // Kept a little longer: only names nobody uses.
  }
}

/** For tests, which use one folder after another as if the runner had restarted. */
export function forgetLoaded(): void {
  loaded.clear();
}
