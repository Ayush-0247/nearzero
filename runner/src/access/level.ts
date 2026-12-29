import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  SERVER_ACCESS_FILE,
  SERVER_ACCESS_LABELS,
  SERVER_ACCESS_LEVELS,
  type ServerAccess,
} from "@nearzero/shared";

/**
 * What this server lets Nearzero do (spec 65.4), read before every command so a change counts at
 * once. On a server it is a file that belongs to root; the Nearzero host's own runner, which runs
 * in a container, gets it as a setting. Nothing the control plane sends reaches either.
 *
 * No file is full access: that is what every server had before there was a choice. A file that
 * can't be read, says something else, or that somebody other than root can write is taken as the
 * narrow level, never the wide one.
 */
export interface AccessSource {
  /** The setting (NEARZERO_RUNNER_ALLOWED), which wins over the file. */
  given: string | null;
  file: string;
}

export function accessSource(env: Record<string, string | undefined>): AccessSource {
  return {
    given: env.NEARZERO_RUNNER_ALLOWED?.trim() || null,
    file: env.NEARZERO_ALLOWED_FILE?.trim() || SERVER_ACCESS_FILE,
  };
}

/** The first word that isn't in a comment; anything but a level's name is the narrow level. */
export function parseAccess(text: string): ServerAccess {
  const word = text
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .find((line) => line !== "");
  return word === "full" ? "full" : "apps";
}

/**
 * Read at once, without waiting: commands sent one after the other start in that order.
 */
export function readAccess(
  source: AccessSource,
  /** Who the file must belong to; the runner's own user in tests, which don't run as root. */
  owner = process.getuid?.() ?? 0,
): ServerAccess {
  if (source.given !== null) return parseAccess(source.given);
  let text: string;
  try {
    const info = statSync(source.file);
    if ((info.uid !== 0 && info.uid !== owner) || (info.mode & 0o022) !== 0) return "apps";
    text = readFileSync(source.file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "full" : "apps";
  }
  return parseAccess(text);
}

export function accessFileText(level: ServerAccess): string {
  return [
    "# What Nearzero may do on this server. Nearzero reads this file and never changes it.",
    "#   apps  its apps, databases and their own data, and nothing else on this server",
    "#   full  commands on this server, its folders, privileged containers and the rest too",
    "# To change it: sudo /usr/local/bin/nearzero-runner allow apps, or sudo /usr/local/bin/nearzero-runner allow full",
    level,
    "",
  ].join("\n");
}

/** Written beside it and moved into place, so a reader never sees half a file. */
export async function writeAccess(file: string, level: ServerAccess): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o755 });
  const next = `${file}.new`;
  await writeFile(next, accessFileText(level), { mode: 0o644 });
  await chmod(next, 0o644);
  await rename(next, file);
}

export function isAccessLevel(value: string): value is ServerAccess {
  return (SERVER_ACCESS_LEVELS as readonly string[]).includes(value);
}

export function accessLabel(level: ServerAccess): string {
  return SERVER_ACCESS_LABELS[level];
}
