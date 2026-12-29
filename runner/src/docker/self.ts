import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import type { ContainerDetails, DockerClient } from "./client.ts";

/**
 * The runner's own container, for the runner of the Nearzero host. Docker gives a container the
 * start of its id as its hostname, but looks a reference up as a name before it tries it as the
 * start of an id, so another container that has those characters as its name would be found
 * first. What is started from the runner's image reaches the server, so the answer is only ever
 * the container whose id it is (spec 65.4).
 */
export async function findSelf(docker: DockerClient): Promise<ContainerDetails | null> {
  const id = await ownId();
  if (id === null) return null;
  const direct = await docker.findContainer(id);
  if (!direct || direct.Id.startsWith(id)) return direct;
  const own = (await docker.listContainers({ all: true })).find((item) => item.Id.startsWith(id));
  return own ? docker.findContainer(own.Id) : null;
}

async function ownId(): Promise<string | null> {
  const name = process.env.HOSTNAME ?? hostname();
  if (/^[0-9a-f]{12,64}$/.test(name)) return name;
  // Given a hostname of its own: Docker keeps the file it is mounted from under the id.
  const mounts = await readFile("/proc/self/mountinfo", "utf8").catch(() => "");
  return /\/containers\/([0-9a-f]{64})\/hostname\s/.exec(mounts)?.[1] ?? null;
}
