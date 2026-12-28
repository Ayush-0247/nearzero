import { posix } from "node:path";
import { isWorkspaceAdmin } from "../access/evaluate.ts";
import { recordAudit } from "../audit/audit.ts";
import type { Db } from "../db/database.ts";
import type { Logger } from "../log.ts";
import { isInstanceAdmin } from "../workspaces/workspaces.ts";

/**
 * Who may deploy options that reach past a service's own containers, on any server (spec 65.3).
 *
 * On the Nearzero host they are root on Nearzero itself, so only instance administrators deploy
 * them, and every key carries the whole definition (host-policy.ts, host-mounts.ts). On other
 * servers a workspace's owners and administrators do. Their deploy approves what it ran, and
 * after that anyone with deploy rights, a push or a webhook may run the same again.
 *
 * What asks again there depends on what was approved. The Docker socket, privileged mode, the
 * server's own folders and the like are control of the server, so any change to the service that
 * has them asks again. A folder that only holds data stays approved while the service changes:
 * otherwise every new image tag would stop a push deploy. Another folder asks.
 */

/** Paths under these are the server itself, not data somebody keeps on it. */
const SYSTEM_TOP = /^(bin|boot|dev|etc|lib\w*|nix|proc|root|run|sbin|snap|sys|usr)$/i;
/** Folders of /var that hold data. The rest (run, spool, cache, ...) belongs to the server. */
const VAR_DATA = /^(backups?|data|log|opt|www)$/;
/** Folders of /var/lib that belong to the server or to Docker. */
const VAR_LIB_SYSTEM =
  /^(apt|cloud|containerd|containers|dbus|docker|dpkg|kubelet|pacman|rancher|rpm|snapd|sudo|systemd)$/;

/**
 * Whether a path of the server only holds data. What the server runs from, a person's own home
 * folder (its SSH keys are in it) and Nearzero's own folders don't.
 */
export function isDataFolder(path: string): boolean {
  if (!path.startsWith("/")) return false;
  const parts = posix.normalize(path).split("/").filter(Boolean);
  const [top, second, third] = parts;
  if (!top || SYSTEM_TOP.test(top)) return false;
  if (parts.some((part) => /^nearzero/i.test(part) || part.endsWith(".sock"))) return false;
  if (top === "home") return third !== undefined && !third.startsWith(".");
  if (top !== "var") return true;
  if (second === "lib") return third !== undefined && !VAR_LIB_SYSTEM.test(third);
  return second !== undefined && VAR_DATA.test(second);
}

/** The server's clock settings, read-only: many images ask for them, and they give nothing away. */
export function isTimeFile(path: string, readOnly: boolean): boolean {
  return readOnly && /^\/etc\/(localtime|timezone)$/.test(posix.normalize(path));
}

/** What an approval on another server is compared by, for a folder mounted into a service. */
export function folderKey(base: string, path: string, readOnly: boolean): string {
  return `folder|${base}|${posix.normalize(path)}|${readOnly ? "ro" : "rw"}`;
}

/** Whether this person's deploy approves such options: null is a push or webhook deploy. */
export async function mayApproveOptions(
  db: Db,
  input: { onHost: boolean; workspaceId: string; personId: string | null },
): Promise<boolean> {
  if (!input.personId) return false;
  if (await isInstanceAdmin(db, input.personId)) return true;
  if (input.onHost) return false;
  const row = await db
    .selectFrom("membership")
    .select("role")
    .where("workspace_id", "=", input.workspaceId)
    .where("person_id", "=", input.personId)
    .executeTakeFirst();
  return row !== undefined && isWorkspaceAdmin(row.role);
}

/** The same for the person a request comes from. */
export function actorApprovesOptions(
  actor: { isInstanceAdmin: boolean; role: Parameters<typeof isWorkspaceAdmin>[0] },
  onHost: boolean,
): boolean {
  return actor.isInstanceAdmin || (!onHost && isWorkspaceAdmin(actor.role));
}

/** The audit log's line for a deploy that approved something new. */
export async function auditApproval(
  services: { db: Db; log: Logger },
  input: {
    workspaceId: string;
    serviceId: string;
    personId: string | null;
    /** What was approved, in words: "Docker socket", "Privileged mode". */
    options: readonly string[];
  },
): Promise<void> {
  await recordAudit(
    services.db,
    services.log,
    { kind: "person", personId: input.personId },
    {
      action: "service.options-approved",
      workspaceId: input.workspaceId,
      target: { kind: "service", id: input.serviceId },
      details: { options: [...new Set(input.options)] },
    },
  );
}

/** What somebody who can't approve them does next. */
export const ASK_AN_ADMIN =
  "Ask an owner or administrator of this workspace to deploy it once. After that you can deploy it yourself.";
