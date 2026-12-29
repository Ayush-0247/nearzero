/**
 * What Nearzero may do on a server (spec 65.4). The server decides, not the dashboard: the level
 * is kept in a file on the server that belongs to root, the runner reads it before every command,
 * and nothing Nearzero sends can change it.
 *
 * - "apps": containers and their own data. The runner refuses commands on the server itself,
 *   the server's folders, the Docker socket, privileged mode and other software's containers.
 * - "full": all of that too. A server without the file has this level, as every server had
 *   before there was a choice.
 */
export const SERVER_ACCESS_LEVELS = ["apps", "full"] as const;
export type ServerAccess = (typeof SERVER_ACCESS_LEVELS)[number];

/** The file on a server; the Nearzero host's own runner gets the level as a setting instead. */
export const SERVER_ACCESS_FILE = "/etc/nearzero/allowed";

export const SERVER_ACCESS_LABELS: Record<ServerAccess, string> = {
  apps: "Apps only",
  full: "Full access",
};

/**
 * The command a person runs on the server to change the level. With its whole path for a runner:
 * sudo doesn't look in /usr/local/bin on the Red Hat family. The host's command has a link where
 * it does.
 */
export function serverAccessCommand(level: ServerAccess, onHost = false): string {
  return `sudo ${onHost ? "nearzero" : "/usr/local/bin/nearzero-runner"} allow ${level}`;
}

/** What a server's Security tab says about it (spec 65.4). */
export const SERVER_ACCESS_TEXT = {
  title: "What Nearzero may do here",
  info: "The server decides this, and nothing in the console can change it. Apps only covers apps, databases and their own data. Full access adds commands on the server, its folders and the Docker socket.",
  change: { apps: "Allow full access", full: "Allow apps only" },
  steps: "Run this on the server. It counts at once, and apps keep running.",
  /** While a server with "apps" still takes the SSH key it was set up with. */
  key: (user: string) => `Nearzero's SSH key can still sign in as ${user}`,
  keyInfo:
    "The key was used to set this server up, and it can do everything that user can. To close that too, take it out of ~/.ssh/authorized_keys on the server. Setup and runner updates need it back.",
} as const;

/** What the runner answers when the server's level doesn't cover what it was asked. */
export function serverAccessRefusal(what: string, onHost = false): string {
  return `${onHost ? "The Nearzero host" : "This server"} only lets Nearzero manage apps, so Nearzero can't ${what}. To allow it, run this on the server: ${serverAccessCommand("full", onHost)}`;
}

/** The two scripts of Nearzero's own that a server with "apps" still runs (spec 46, 36). */
export const SECURITY_MODES = ["check", "enable", "disable", "update"] as const;
export type SecurityMode = (typeof SECURITY_MODES)[number];
export const SERVER_RESTART_SCRIPTS = ["prepare", "restart", "boot"] as const;
export type ServerRestartScript = (typeof SERVER_RESTART_SCRIPTS)[number];
