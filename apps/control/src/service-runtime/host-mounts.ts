import { createHash } from "node:crypto";
import { AppError } from "@nearzero/shared";
import type { ColumnType } from "kysely";
import { isSocketPath } from "../compose-runtime/privileged.ts";
import type { Db } from "../db/database.ts";
import type { WorkspaceActor } from "../http/actor.ts";
import type { SecretBox } from "../security/secret-box.ts";
import { secretsContext } from "../services/records.ts";
import { variablesForDeploy } from "../variables/deploy.ts";
import {
  type AppMount,
  type AppSecrets,
  type AppSettings,
  type AppSource,
  readAppSettings,
} from "./app-settings.ts";
import {
  ASK_AN_ADMIN,
  actorApprovesOptions,
  folderKey,
  isDataFolder,
  isTimeFile,
  mayApproveOptions,
} from "./server-options.ts";

/**
 * The Nearzero host runs the control plane itself, so what reaches past a service's own
 * containers there is root on Nearzero (spec 24 G3, 22.2, 22.5). Two rules live here:
 *
 * - Only instance administrators and the workspaces they allow deploy to the host. Withdrawing a
 *   workspace's allowance stops its deploys there too, whoever or whatever starts them (B1-07):
 *   people, the Agent, pushes and webhooks.
 * - An application's bind mounts on the host (the Docker socket, `/`, any server path) are for
 *   instance administrators (30b R2-07, B1-02), as Compose's privileged options are. An
 *   administrator's deploy approves exactly those mounts in exactly that definition: everything
 *   that shapes what runs (spec 31's decision on host approvals, C1-04): the source, builder,
 *   commands, every mount, the variables (names and values after references are filled in), the
 *   published ports and the service port. Anyone else's deploy, and pushes and webhooks, may run
 *   the same again, and any change needs an administrator first. Routes change without a deploy,
 *   so hostnames of such an app are for administrators too (hostRouteRefusal).
 *
 * On other servers a workspace's owners and administrators approve bind mounts in the same way
 * (spec 65.3), and a folder that only holds data stays approved while the app changes
 * (server-options.ts).
 */

export interface HostApprovalTable {
  service_id: string;
  approved_keys: ColumnType<string[], string[] | undefined, string[]>;
  approved_by: string | null;
  approved_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

declare module "../db/schema.ts" {
  interface Database {
    host_approval: HostApprovalTable;
  }
}

export const HOST_WITHDRAWN =
  "This workspace isn't allowed on the Nearzero host any more, so nothing of it deploys there. Ask a Nearzero administrator to allow it again, or create the service on another server.";

/** The install's first workspace, or one an instance administrator allowed onto the host. */
export async function workspaceMayUseHost(db: Db, workspaceId: string): Promise<boolean> {
  const [first, allowed] = await Promise.all([
    db.selectFrom("install_state").select("first_workspace_id").executeTakeFirst(),
    db
      .selectFrom("host_allowed_workspace")
      .select("workspace_id")
      .where("workspace_id", "=", workspaceId)
      .executeTakeFirst(),
  ]);
  return first?.first_workspace_id === workspaceId || allowed !== undefined;
}

export interface MountFinding {
  kind: "docker-socket" | "host-path";
  message: string;
  /** The mount and the definition it is in (see appDefinitionFingerprint). */
  key: string;
}

type BindMount = Extract<AppMount, { type: "bind" }>;

function bindMounts(settings: AppSettings): BindMount[] {
  return settings.mounts.filter((mount): mount is BindMount => mount.type === "bind");
}

/** Where the code comes from, without anything secret. */
function sourceIdentity(source: AppSource | null): unknown {
  if (!source) return null;
  switch (source.type) {
    case "git":
      return ["git", source.url, source.branch, source.buildPath, source.submodules];
    case "provider":
      return [
        "provider",
        source.providerId,
        source.repository,
        source.branch,
        source.buildPath,
        source.submodules,
      ];
    case "image":
      return ["image", source.image, source.registry?.address ?? null];
    case "upload":
      return ["upload", source.buildPath, source.upload?.sha256 ?? null];
  }
}

/**
 * What an application on the host runs, as its deploy runs it: the saved settings, the file mount
 * contents, and its variables resolved (or why they couldn't be).
 */
export interface AppDefinition {
  settings: AppSettings;
  /** File mount contents, by mount id. */
  files: Readonly<Record<string, string>>;
  runtime: ResolvedValues;
  /** Build variables; not used for image sources, which build nothing. */
  build: ResolvedValues;
}

/** Variables with their references filled in, or the names that couldn't be. */
export type ResolvedValues =
  | { ok: true; values: Readonly<Record<string, string>> }
  | { ok: false; unresolved: string };

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sortedEntries(values: ResolvedValues): unknown {
  if (!values.ok) return ["unresolved", values.unresolved];
  return Object.entries(values.values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function mountIdentity(mount: AppMount, files: AppDefinition["files"]): unknown {
  switch (mount.type) {
    case "bind":
      return ["bind", mount.hostPath, mount.containerPath, mount.readOnly];
    case "volume":
      return ["volume", mount.volume ?? mount.name, mount.containerPath];
    case "file":
      return ["file", mount.containerPath, digestOf(files[mount.id] ?? "")];
  }
}

/**
 * A fingerprint of everything that shapes what an application runs (C1-04): its source, builder,
 * commands (the one before going live included), mounts (file contents by digest), published
 * ports, service port and variables. Values only ever enter it through the digest.
 */
export function appDefinitionFingerprint(definition: AppDefinition): string {
  const { settings } = definition;
  const byJson = (items: unknown[]) =>
    items.map((item) => JSON.stringify(item)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const text = JSON.stringify([
    sourceIdentity(settings.source),
    settings.builder,
    settings.commands,
    byJson(settings.mounts.map((mount) => mountIdentity(mount, definition.files))),
    byJson(
      settings.ports.map((port) => [
        port.containerPort,
        port.publishedPort,
        port.protocol,
        port.mode,
      ]),
    ),
    settings.servicePortAuto ? "auto" : settings.servicePort,
    sortedEntries(definition.runtime),
    settings.source?.type === "image" ? null : sortedEntries(definition.build),
    // Only when there is one, so approvals given before spec 54 stay valid.
    ...(settings.deploy.beforeCommand ? [["before", settings.deploy.beforeCommand]] : []),
  ]);
  return digestOf(text).slice(0, 24);
}

function resolved(result: Awaited<ReturnType<typeof variablesForDeploy>>): ResolvedValues {
  if (!result.ok) {
    return {
      ok: false,
      unresolved: result.errors.map((error) => error.reference ?? error.name).join(",") || "?",
    };
  }
  return {
    ok: true,
    values: Object.fromEntries(result.variables.map((variable) => [variable.name, variable.value])),
  };
}

/**
 * An application's definition as it is saved now, for the check before a deploy is queued and
 * for the move's approval. `settings` replaces the saved settings when given.
 */
export async function savedAppDefinition(
  db: Db,
  box: SecretBox,
  serviceId: string,
  settings?: Record<string, unknown> | null,
): Promise<AppDefinition> {
  const row = await db
    .selectFrom("service")
    .select(["settings", "secrets_sealed"])
    .where("id", "=", serviceId)
    .executeTakeFirstOrThrow();
  const app = readAppSettings(settings === undefined ? row.settings : settings);
  let secrets: AppSecrets | null = null;
  if (row.secrets_sealed) {
    const opened = box.open(row.secrets_sealed, secretsContext(serviceId));
    secrets = opened.ok ? (JSON.parse(opened.value) as AppSecrets) : null;
  }
  const [runtime, build] = await Promise.all([
    variablesForDeploy(db, box, serviceId, "runtime"),
    app.source?.type === "image"
      ? Promise.resolve(null)
      : variablesForDeploy(db, box, serviceId, "build"),
  ]);
  return {
    settings: app,
    files: secrets?.files ?? {},
    runtime: resolved(runtime),
    build: build ? resolved(build) : { ok: true, values: {} },
  };
}

function mountMessage(mount: BindMount): { kind: MountFinding["kind"]; message: string } {
  if (isSocketPath(mount.hostPath)) {
    return {
      kind: "docker-socket",
      message: `The mount at ${mount.containerPath} is ${mount.hostPath}, which holds the Docker socket: control of every container on the server.`,
    };
  }
  return {
    kind: "host-path",
    message: `The mount at ${mount.containerPath} is the server's folder ${mount.hostPath}, outside the service's own volumes.`,
  };
}

/** An application's bind mounts that need an approval on this server, each with its key. */
export function appMountFindings(definition: AppDefinition, onHost: boolean): MountFinding[] {
  const fingerprint = appDefinitionFingerprint(definition);
  return bindMounts(definition.settings)
    .filter((mount) => onHost || !isTimeFile(mount.hostPath, mount.readOnly))
    .map((mount) => ({
      ...mountMessage(mount),
      key:
        !onHost && isDataFolder(mount.hostPath)
          ? folderKey(`mount:${mount.containerPath}`, mount.hostPath, mount.readOnly)
          : `bind:${mount.hostPath}:${mount.containerPath}:${mount.readOnly ? "ro" : "rw"}@${fingerprint}`,
    }));
}

function mountedKinds(findings: readonly MountFinding[]): string {
  return [
    ...new Set(
      findings.map((finding) =>
        finding.kind === "docker-socket" ? "the Docker socket" : "server folders",
      ),
    ),
  ].join(" and ");
}

/** The refusal on any server but the Nearzero host. */
export function serverMountRefusal(findings: readonly MountFinding[]): string {
  return `This application mounts ${mountedKinds(findings)}, and that reaches past its own container. ${ASK_AN_ADMIN}`;
}

export function hostMountRefusal(findings: readonly MountFinding[]): string {
  const kinds = mountedKinds(findings);
  return `This application mounts ${kinds} of the Nearzero host itself. On the Nearzero host only Nearzero administrators can deploy bind mounts. Use a volume instead, or deploy the application to another server.`;
}

async function approvedKeys(db: Db, serviceId: string): Promise<Set<string>> {
  const row = await db
    .selectFrom("host_approval")
    .select("approved_keys")
    .where("service_id", "=", serviceId)
    .executeTakeFirst();
  return new Set(row?.approved_keys ?? []);
}

export type MountDecision =
  | { allowed: true; approve: boolean; findings: MountFinding[] }
  | { allowed: false; message: string; unapproved: MountFinding[]; findings: MountFinding[] };

/** Whether this application's bind mounts may run on this server for this person (null: none). */
export async function mountDecision(
  db: Db,
  input: {
    serviceId: string;
    workspaceId: string;
    onHost: boolean;
    definition: AppDefinition;
    personId: string | null;
    /** Whether their deploy approves, when the caller knows (server-options.ts). */
    mayApprove?: boolean;
  },
): Promise<MountDecision> {
  const findings = appMountFindings(input.definition, input.onHost);
  if (findings.length === 0) return { allowed: true, approve: false, findings };
  if (input.mayApprove ?? (await mayApproveOptions(db, input))) {
    return { allowed: true, approve: true, findings };
  }
  const approved = await approvedKeys(db, input.serviceId);
  const unapproved = findings.filter((finding) => !approved.has(finding.key));
  if (unapproved.length === 0) return { allowed: true, approve: false, findings };
  const message = input.onHost ? hostMountRefusal(unapproved) : serverMountRefusal(unapproved);
  return { allowed: false, message, unapproved, findings };
}

/** Records the bind mounts an approver deployed. Answers whether any of them is new. */
export async function recordMountApproval(
  db: Db,
  serviceId: string,
  findings: readonly MountFinding[],
  personId: string | null,
): Promise<boolean> {
  const keys = [...new Set(findings.map((finding) => finding.key))].sort();
  const before = await approvedKeys(db, serviceId);
  await db
    .insertInto("host_approval")
    .values({ service_id: serviceId, approved_keys: keys, approved_by: personId })
    .onConflict((conflict) =>
      conflict.column("service_id").doUpdateSet({
        approved_keys: keys,
        approved_by: personId,
        approved_at: new Date(),
      }),
    )
    .execute();
  return keys.some((key) => !before.has(key));
}

/**
 * Saving mounts (spec 06 6.8): on the host, a bind mount that is new or changed is refused for
 * anyone but instance administrators; mounts already saved may stay as they are. Elsewhere it
 * is allowed, and the answer warns about it and says who has to deploy it (spec 65.3).
 */
export function checkMountsOnSave(input: {
  onHost: boolean;
  /** Whether this person's deploy approves bind mounts on this server. */
  isAdmin: boolean;
  before: readonly AppMount[];
  after: readonly AppMount[];
}): string[] {
  const kept = new Set(
    input.before
      .filter((mount): mount is BindMount => mount.type === "bind")
      .map((mount) => `${mount.hostPath}\u0000${mount.containerPath}\u0000${mount.readOnly}`),
  );
  const binds = input.after.filter((mount): mount is BindMount => mount.type === "bind");
  if (input.onHost && !input.isAdmin) {
    const added = binds.filter(
      (mount) => !kept.has(`${mount.hostPath}\u0000${mount.containerPath}\u0000${mount.readOnly}`),
    );
    if (added.length > 0) {
      const findings = added.map((mount) => ({ ...mountMessage(mount), key: "" }));
      throw new AppError(
        "forbidden",
        `${findings.map((finding) => finding.message).join(" ")} ${hostMountRefusal(findings)}`,
      );
    }
    return [];
  }
  if (input.onHost) return [];
  const warned = binds.filter((mount) => !isTimeFile(mount.hostPath, mount.readOnly));
  const isNew = warned.some(
    (mount) => !kept.has(`${mount.hostPath}\u0000${mount.containerPath}\u0000${mount.readOnly}`),
  );
  return [
    ...warned.map((mount) => `Warning: ${mountMessage(mount).message}`),
    ...(isNew && !input.isAdmin ? [ASK_AN_ADMIN] : []),
  ];
}

/**
 * Before a deploy or Reload is queued: on the host the workspace must still be allowed there
 * (B1-07), and on every server an application's bind mounts must be approved for this person. The
 * pipeline checks the same again for every deploy, pushes and webhooks included.
 */
export async function hostDeployPrecheck(
  services: { db: Db; secrets: SecretBox },
  actor: Pick<WorkspaceActor, "isInstanceAdmin" | "personId" | "role" | "workspace">,
  row: {
    id: string;
    kind: string;
    server_id: string | null;
    settings: Record<string, unknown> | null;
  },
): Promise<void> {
  const { db } = services;
  const onHost = row.server_id === null;
  if (onHost && !actor.isInstanceAdmin && !(await workspaceMayUseHost(db, actor.workspace.id))) {
    throw new AppError("forbidden", HOST_WITHDRAWN);
  }
  if (row.kind !== "application" || actorApprovesOptions(actor, onHost)) return;
  if (bindMounts(readAppSettings(row.settings)).length === 0) return;
  const definition = await savedAppDefinition(db, services.secrets, row.id, row.settings);
  // Variables that can't be resolved fail the deploy itself, with their names.
  if (!definition.runtime.ok || !definition.build.ok) return;
  const decision = await mountDecision(db, {
    serviceId: row.id,
    workspaceId: actor.workspace.id,
    onHost,
    definition,
    personId: actor.personId,
    mayApprove: false,
  });
  if (!decision.allowed) throw new AppError("forbidden", decision.message);
}

export const HOST_ROUTE_REFUSAL =
  "On the Nearzero host only Nearzero administrators can change the hostnames of a service that reaches the host itself (bind mounts, or Compose options a Nearzero administrator approved). Ask one to add it.";

/**
 * Hostnames of a host service that needs an administrator's approval (C1-04): routes are part of
 * what was approved and change without a deploy, so only instance administrators add, connect or
 * generate them. For apps that is any app with bind mounts on the host; for Compose, an inner
 * service with an approved privileged option (or a stack-wide one). Returns the refusal, or null.
 */
export async function hostRouteRefusal(
  db: Db,
  actor: { isInstanceAdmin: boolean },
  service: {
    id: string;
    kind: string;
    serverId: string | null;
    settings: Record<string, unknown> | null;
  },
  composeService: string | null,
): Promise<string | null> {
  if (actor.isInstanceAdmin || service.serverId !== null) return null;
  if (service.kind === "application") {
    return bindMounts(readAppSettings(service.settings)).length > 0 ? HOST_ROUTE_REFUSAL : null;
  }
  if (service.kind !== "compose") return null;
  const stack = await db
    .selectFrom("compose_stack")
    .select("approved_keys")
    .where("service_id", "=", service.id)
    .executeTakeFirst();
  const owners = new Set((stack?.approved_keys ?? []).map((key) => key.split("|")[0] ?? ""));
  return owners.has("*") || (composeService !== null && owners.has(composeService))
    ? HOST_ROUTE_REFUSAL
    : null;
}
