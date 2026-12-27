import { readFile } from "node:fs/promises";

/**
 * Which boot of the server this is (spec 46.7): the kernel's boot id, and for a runner on the
 * server itself process 1's start too, as a server that is itself a container keeps its host's
 * kernel. A runner in a container (the Nearzero host's) sees that container's process 1, which
 * changes with every update of Nearzero, so there the kernel's id alone counts. Undefined where
 * the system doesn't say.
 */
export async function bootId(containerized: boolean, proc = "/proc"): Promise<string | undefined> {
  try {
    const kernel = (await readFile(`${proc}/sys/kernel/random/boot_id`, "utf8")).trim();
    if (!kernel) return undefined;
    if (containerized) return kernel;
    // The name of process 1 is in parentheses and may hold spaces; its start is the 22nd field.
    const stat = await readFile(`${proc}/1/stat`, "utf8");
    const start = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[19];
    return start ? `${kernel}-${start}` : kernel;
  } catch {
    return undefined;
  }
}
