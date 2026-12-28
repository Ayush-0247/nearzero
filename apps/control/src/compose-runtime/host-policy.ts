import type { Db } from "../db/database.ts";
import {
  ASK_AN_ADMIN,
  folderKey,
  isDataFolder,
  isTimeFile,
  mayApproveOptions,
} from "../service-runtime/server-options.ts";
import type { Finding } from "./privileged.ts";

export type { ComposeStackTable } from "./tables.ts";

/**
 * Privileged Compose options on the Nearzero host (spec 07 7.3, 24 G3). The host runs the
 * control plane itself, so host mounts, the Docker socket, the host's network and namespaces,
 * privileged mode, added capabilities and the rest are root on Nearzero. They are refused there
 * for anyone but instance administrators.
 *
 * When an instance administrator deploys a stack with such options, exactly those options in
 * exactly those definitions are remembered as approved (privileged.ts: the keys carry each
 * service's fingerprint). Later deploys by anyone with deploy rights, and push and webhook
 * deploys (which have no person), may run the same again; a new privileged option, or any change
 * to a service that has one, needs an administrator's deploy first. Other Compose files (include,
 * extends with file) are never approved: Compose reads them on the server, so they could say
 * anything by the next deploy.
 *
 * On other servers the workspace's owners and administrators deploy them, and approve in the same
 * way (spec 65.3), with three differences. A folder that only holds data stays approved while the
 * rest of its service changes (server-options.ts). Joining a network outside the stack, and the
 * server's clock settings read-only, ask nobody. And a repository's file may pull in other files
 * of that repository once it is approved: whoever pushes there already decides what runs.
 */

export function hostRefusal(findings: readonly Finding[]): string {
  const kinds = [...new Set(findings.map((finding) => finding.label.toLowerCase()))].join(", ");
  const unchecked = findings.some((finding) => !finding.approvable)
    ? " Compose files that pull in other files (include, or extends with file) are checked only when a Nearzero administrator deploys them, every time."
    : "";
  return `This Compose file uses options that reach the Nearzero host itself (${kinds}). On the Nearzero host only Nearzero administrators can deploy them.${unchecked} Remove them, or deploy the stack to another server.`;
}

/** The refusal on any other server. */
export function serverRefusal(findings: readonly Finding[]): string {
  const kinds = [...new Set(findings.map((finding) => finding.label.toLowerCase()))].join(", ");
  const unchecked = findings.some((finding) => !finding.approvable)
    ? " A pasted Compose file that pulls in other files is checked only when they deploy it, every time."
    : "";
  return `This Compose file uses options that reach past its own containers (${kinds}). ${ASK_AN_ADMIN}${unchecked}`;
}

/**
 * What an approval of this finding is compared by on another server: its key, "never" when
 * nothing can approve it for later deploys, or null when it asks nobody.
 */
function keyElsewhere(finding: Finding, fromRepository: boolean): string | null {
  if (finding.joinsNetwork) return null;
  if (!finding.approvable && !fromRepository) return "never";
  if (finding.kind === "host-path" && finding.folder) {
    const { path, readOnly } = finding.folder;
    if (isTimeFile(path, readOnly)) return null;
    if (isDataFolder(path)) return folderKey(finding.key.split("@")[0] ?? "", path, readOnly);
  }
  return finding.key;
}

export interface AskedOption {
  finding: Finding;
  /** What its approval is compared by; null when only an approver's own deploy runs it. */
  key: string | null;
}

/** The findings somebody has to approve on this server. */
export function askedOptions(
  findings: readonly Finding[],
  where: { onHost: boolean; fromRepository: boolean },
): AskedOption[] {
  return findings.flatMap((finding) => {
    if (where.onHost) return [{ finding, key: finding.approvable ? finding.key : null }];
    const key = keyElsewhere(finding, where.fromRepository);
    return key === null ? [] : [{ finding, key: key === "never" ? null : key }];
  });
}

export function optionKeys(asked: readonly AskedOption[]): string[] {
  return [...new Set(asked.flatMap(({ key }) => (key === null ? [] : [key])))].sort();
}

export type OptionsDecision =
  | { allowed: true; approve: boolean; approvedBefore: boolean; asked: AskedOption[] }
  | { allowed: false; message: string; unapproved: Finding[] };

export async function approvedKeys(db: Db, serviceId: string): Promise<Set<string>> {
  const row = await db
    .selectFrom("compose_stack")
    .select("approved_keys")
    .where("service_id", "=", serviceId)
    .executeTakeFirst();
  return new Set(row?.approved_keys ?? []);
}

/** Whether these findings may run on this server for this person (null: a push or webhook deploy). */
export async function optionsDecision(
  db: Db,
  input: {
    serviceId: string;
    workspaceId: string;
    onHost: boolean;
    fromRepository: boolean;
    findings: readonly Finding[];
    personId: string | null;
    /** Whether their deploy approves, when the caller knows (server-options.ts). */
    mayApprove?: boolean;
  },
): Promise<OptionsDecision> {
  const asked = askedOptions(input.findings, input);
  if (asked.length === 0) return { allowed: true, approve: false, approvedBefore: false, asked };
  if (input.mayApprove ?? (await mayApproveOptions(db, input))) {
    return { allowed: true, approve: true, approvedBefore: false, asked };
  }
  const approved = await approvedKeys(db, input.serviceId);
  const unapproved = asked
    .filter(({ key }) => key === null || !approved.has(key))
    .map(({ finding }) => finding);
  if (unapproved.length === 0)
    return { allowed: true, approve: false, approvedBefore: true, asked };
  return {
    allowed: false,
    message: input.onHost ? hostRefusal(unapproved) : serverRefusal(unapproved),
    unapproved,
  };
}

/**
 * Records the options an approver deployed, in place of what was approved before. Answers whether
 * any of them is new, so the audit log names an approval once and not with every deploy.
 */
export async function recordApproval(
  db: Db,
  serviceId: string,
  keys: readonly string[],
  personId: string | null,
): Promise<boolean> {
  const before = await approvedKeys(db, serviceId);
  await db
    .insertInto("compose_stack")
    .values({
      service_id: serviceId,
      approved_keys: [...keys],
      approved_by: personId,
      approved_at: new Date(),
    })
    .onConflict((conflict) =>
      conflict.column("service_id").doUpdateSet({
        approved_keys: [...keys],
        approved_by: personId,
        approved_at: new Date(),
        updated_at: new Date(),
      }),
    )
    .execute();
  return keys.some((key) => !before.has(key));
}
