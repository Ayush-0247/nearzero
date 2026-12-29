import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ServerAccess } from "@nearzero/shared";

/**
 * The runner's own service on a server that only lets Nearzero manage apps (spec 65.4). What a
 * command may do is judged by the gate; this is the second line, for a mistake in the runner's
 * own code: systemd keeps the system read-only for its process and hides people's home folders,
 * the password file and the SSH settings and keys from it.
 *
 * `nearzero-runner allow apps` writes the limits beside the service and restarts the runner;
 * `allow full` takes them away. A server without systemd has none, and the gate all the same.
 */

const SERVICE = "nearzero-runner.service";
const UNIT = `/etc/systemd/system/${SERVICE}`;
export const LIMITS_FILE = `${UNIT}.d/allowed.conf`;
/** Set by the limits, so the runner knows which work of its own has to run outside them. */
const LIMITED = "NEARZERO_RUNNER_LIMITED";

/** What the runner writes itself: its settings' folder (the router, DNS) and ufw's rules. */
const WRITES = ["/etc/nearzero", "/etc/ufw"];
const HIDDEN = [
  "/etc/shadow",
  "/etc/shadow-",
  "/etc/gshadow",
  "/etc/gshadow-",
  "/etc/ssh",
  "/etc/sudoers",
  "/etc/sudoers.d",
];

/** "-" before a path: one this server doesn't have is passed over. */
const paths = (list: readonly string[]) => list.map((path) => `-${path}`).join(" ");

export function limitsText(levelFile: string): string {
  return [
    `# Written by "nearzero-runner allow apps" and removed by "nearzero-runner allow full".`,
    "[Service]",
    `Environment=${LIMITED}=1`,
    "ProtectSystem=full",
    `ReadWritePaths=${paths(WRITES)}`,
    `ReadOnlyPaths=${paths([levelFile])}`,
    "ProtectHome=yes",
    `InaccessiblePaths=${paths(HIDDEN)}`,
    "",
  ].join("\n");
}

export function serviceIsLimited(env: Record<string, string | undefined> = process.env): boolean {
  return env[LIMITED] === "1";
}

/**
 * How a program of Nearzero's own (its security updates, the restart, what setup added) runs
 * outside the limits: as a unit of its own that ends with it, its output and exit code coming
 * back here.
 */
export function outsideTheService(
  unit: string,
  argv: readonly string[],
  env: Record<string, string> = {},
): string[] {
  return [
    "systemd-run",
    "--quiet",
    "--pipe",
    "--wait",
    "--collect",
    `--unit=${unit}`,
    ...Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`),
    "--",
    ...argv,
  ];
}

export function outsideUnit(): string {
  return `nearzero-runner-work-${crypto.randomUUID().slice(0, 13)}`;
}

export interface ServiceDeps {
  /** Whether systemd runs the runner here. */
  managed(): Promise<boolean>;
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Runs a program to its end and says whether it worked. */
  run(argv: readonly string[]): Promise<boolean>;
}

const there = (path: string) =>
  readdir(path).then(
    () => true,
    () => false,
  );

export const systemService: ServiceDeps = {
  managed: async () =>
    (await there("/run/systemd/system")) && (await systemService.read(UNIT)) !== null,
  read: (path) => readFile(path, "utf8").catch(() => null),
  write: async (path, text) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeFile(path, text, { mode: 0o644 });
  },
  remove: async (path) => {
    await rm(path, { force: true });
  },
  run: async (argv) => {
    const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    return (await child.exited) === 0;
  },
};

/**
 * Puts the limits on the runner's service, or takes them off, and restarts it when that changed
 * something. False: the service couldn't be changed or restarted, and the level counts anyway.
 */
export async function limitService(
  level: ServerAccess,
  levelFile: string,
  deps: ServiceDeps = systemService,
): Promise<boolean> {
  if (!(await deps.managed())) return true;
  const wanted = level === "apps" ? limitsText(levelFile) : null;
  if ((await deps.read(LIMITS_FILE)) === wanted) return true;
  try {
    if (wanted === null) await deps.remove(LIMITS_FILE);
    else await deps.write(LIMITS_FILE, wanted);
    return (
      (await deps.run(["systemctl", "daemon-reload"])) &&
      (await deps.run(["systemctl", "try-restart", SERVICE]))
    );
  } catch {
    return false;
  }
}
