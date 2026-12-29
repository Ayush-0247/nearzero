import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerClient } from "../docker/client.ts";

/**
 * What ran on this server when Nearzero restarted it (spec 46.7, 65.4). A container with no
 * restart policy, often a tunnel the server's addresses come through, stays off after a restart,
 * and Nearzero starts it again. On a server that only lets Nearzero manage apps it may start
 * somebody else's container for that reason only, so the runner notes what runs right before the
 * restart itself: nothing it is sent later can add to the list.
 */

const FILE = "running-before-restart.json";
/** Long after a server is back; the list is for its own restart, not for ever. */
const COUNTS_FOR_MS = 24 * 3_600_000;

export async function noteRunning(docker: DockerClient, workDirectory: string): Promise<void> {
  const running = await docker.listContainers({ all: false });
  await mkdir(workDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(workDirectory, FILE),
    `${JSON.stringify({ at: Date.now(), ids: running.map((item) => item.Id) })}\n`,
    { mode: 0o600 },
  );
}

export async function ranBeforeRestart(
  workDirectory: string,
  id: string,
  now = Date.now(),
): Promise<boolean> {
  try {
    const { at, ids } = JSON.parse(await readFile(join(workDirectory, FILE), "utf8"));
    return (
      typeof at === "number" && now - at < COUNTS_FOR_MS && Array.isArray(ids) && ids.includes(id)
    );
  } catch {
    return false;
  }
}
