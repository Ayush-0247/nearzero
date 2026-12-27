import {
  AppError,
  AUDIT_COPY_MESSAGES,
  type BackupProvider,
  type CreateDestinationRequest,
  DESTINATION_MESSAGES,
  type DestinationKind,
  destinationDeletedMessage,
  destinationKind,
  destinationNotPublicMessage,
  destinationTestFailed,
  destinationTestOk,
  duplicateDestinationMessage,
  type HostKeyAnswer,
  PROVIDER_PRESETS,
  type ReadHostKeyRequest,
  type RunnerDestination,
  type TestDestinationValuesRequest,
  type UpdateDestinationRequest,
} from "@nearzero/shared";
import { sql } from "kysely";
import type { WorkspaceAccess } from "../access/grants.ts";
import type { AccessTarget, ObjectRegistry } from "../access/objects.ts";
import { recordAudit } from "../audit/audit.ts";
import "../audit/copies/tables.ts";
import type { Db } from "../db/database.ts";
import { auditActor, type WorkspaceActor } from "../http/actor.ts";
import { isOurId, serviceTarget } from "../projects/objects.ts";
import { grantToCreator, refreshAccess } from "../projects/scope.ts";
import { HOST_TARGET, RunnerCommandError } from "../runners/hub.ts";
import { loadService } from "../services/records.ts";
import type { ControlServices } from "../services.ts";
import { publicHost } from "./addresses.ts";
import {
  type AzureView,
  changedPlace,
  type DestinationKeys,
  type DestinationPlace,
  type HostKeyView,
  hostKeyView,
  hostOf,
  keysFrom,
  kindViews,
  oldRunnerMessage,
  PLACE_COLUMNS,
  placeDetails,
  placeFrom,
  runnerDestination,
  runnerTooOld,
  type SftpView,
  samePlace,
  typesKeys,
} from "./places.ts";
import { cancelWaitingRuns } from "./runs.ts";
import { volumeSharers } from "./volumes.ts";
import "./tables.ts";

/**
 * Backup destinations (spec 17.1, 59): the S3-compatible buckets, Azure containers and SFTP
 * servers a workspace backs up to. The keys are sealed with the install key the moment they
 * arrive and never leave the platform again except to a runner carrying out a backup; views show
 * only who saved them and when (spec 23.4).
 */

export interface DestinationView {
  id: string;
  name: string;
  kind: DestinationKind;
  provider: BackupProvider;
  providerLabel: string;
  endpoint: string;
  /** The bucket, the container or the folder. */
  bucket: string;
  region: string;
  /** An SFTP server's own parts, and an Azure account's; null for the other kinds. */
  sftp: SftpView | null;
  azure: AzureView | null;
  keys: { savedAt: string; savedBy: string | null; readable: boolean };
  schedules: number;
  createdAt: string;
  updatedAt: string;
}

export interface DestinationList {
  destinations: DestinationView[];
  can: { use: boolean; manage: boolean };
}

const NOT_FOUND =
  "This destination doesn't exist in this workspace, or you don't have access to it.";

export function destinationTarget(id: string): AccessTarget {
  return { kind: "backup_destination", id };
}

/** Destinations are given one by one in the access dialogs (spec 32.13). */
export function registerDestinationObjects(registry: ObjectRegistry): void {
  if (registry.has("backup_destination")) return;
  registry.register("backup_destination", {
    async resolve(db: Db, workspaceId, ids) {
      const wanted = ids.filter(isOurId);
      if (wanted.length === 0) return [];
      const rows = await db
        .selectFrom("backup_destination")
        .select("id")
        .where("workspace_id", "=", workspaceId)
        .where("id", "in", wanted)
        .execute();
      return rows.map((row) => destinationTarget(row.id));
    },
  });
}

/**
 * A destination's name for this person (32.13): "Another destination" for one they weren't
 * given, where their own service's schedule or backup sits on it.
 */
export function destinationName(
  viewer: WorkspaceAccess | undefined,
  id: string | null,
  name: string,
): string {
  if (!viewer || id === null) return name;
  return viewer.nameFor(destinationTarget(id), name);
}
function keysContext(workspaceId: string, destinationId: string): string {
  return `workspace:${workspaceId}:backup-destination:${destinationId}`;
}

/** Seeing destinations needs either backup right (spec 17.5), and each one given (32.13). */
export function destinationRights(actor: WorkspaceActor): { use: boolean; manage: boolean } {
  return {
    use: actor.access.can("destinations.use"),
    manage: actor.access.can("destinations.manage"),
  };
}

async function requireSight(actor: WorkspaceActor): Promise<void> {
  if (destinationRights(actor).manage) return;
  await actor.access.require("destinations.use");
}

function personName(row: { first_name: string | null; last_name: string | null; email: string }) {
  const name = [row.first_name, row.last_name].filter(Boolean).join(" ").trim();
  return name || row.email;
}

async function views(
  services: ControlServices,
  workspaceId: string,
  ids?: string[],
  viewer?: WorkspaceAccess,
): Promise<DestinationView[]> {
  let query = services.db
    .selectFrom("backup_destination as d")
    .leftJoin("person as p", "p.id", "d.keys_saved_by")
    .select([
      "d.id",
      "d.name",
      "d.provider",
      "d.endpoint",
      "d.bucket",
      "d.region",
      "d.sftp_user",
      "d.host_key",
      "d.keys_sealed",
      "d.keys_saved_at",
      "d.created_at",
      "d.updated_at",
      "p.first_name",
      "p.last_name",
      "p.email",
    ])
    .where("d.workspace_id", "=", workspaceId)
    .orderBy(sql`lower(d.name)`);
  if (ids) query = query.where("d.id", "in", ids);
  // Only the destinations the person was given (32.13).
  const rows = (await query.execute()).filter(
    (row) => !viewer || viewer.can("destination.see", destinationTarget(row.id)),
  );
  // Schedules are counted among the services the person can see: others' are neither shown nor
  // counted.
  const schedules =
    rows.length === 0
      ? []
      : await services.db
          .selectFrom("backup_schedule as s")
          .innerJoin("service as v", "v.id", "s.service_id")
          .select(["s.destination_id", "v.id", "v.project_id", "v.environment_id"])
          .where("s.workspace_id", "=", workspaceId)
          .where(
            "s.destination_id",
            "in",
            rows.map((row) => row.id),
          )
          .execute();
  return rows.map((row) => {
    const keys = openKeys(services, workspaceId, row.id, row.keys_sealed);
    return {
      id: row.id,
      name: row.name,
      provider: row.provider,
      providerLabel: PROVIDER_PRESETS[row.provider].label,
      endpoint: row.endpoint,
      bucket: row.bucket,
      region: row.region,
      ...kindViews(row, keys),
      keys: {
        savedAt: new Date(row.keys_saved_at).toISOString(),
        savedBy: row.email ? personName({ ...row, email: row.email }) : null,
        readable: keys !== null,
      },
      schedules: schedules.filter(
        (schedule) =>
          schedule.destination_id === row.id &&
          (!viewer || viewer.can("service.see", serviceTarget(schedule))),
      ).length,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  });
}

async function one(
  services: ControlServices,
  workspaceId: string,
  id: string,
  viewer?: WorkspaceAccess,
) {
  if (!isOurId(id)) throw new AppError("not_found", NOT_FOUND);
  const [view] = await views(services, workspaceId, [id], viewer);
  if (!view) throw new AppError("not_found", NOT_FOUND);
  return view;
}

export async function listDestinations(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<DestinationList> {
  await requireSight(actor);
  return {
    destinations: await views(services, actor.workspace.id, undefined, actor.access),
    can: destinationRights(actor),
  };
}

export async function getDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<DestinationView> {
  // One they weren't given is "not found" before anything else (32.13).
  const view = await one(services, actor.workspace.id, id, actor.access);
  await requireSight(actor);
  return view;
}

/** A destination the person was given and may change: not found, or refused, otherwise. */
async function managed(services: ControlServices, actor: WorkspaceActor, id: string) {
  const view = await one(services, actor.workspace.id, id, actor.access);
  actor.access.check("destination.manage", destinationTarget(id), NOT_FOUND);
  return view;
}

/**
 * Whether the person may back up everything this destination's schedules back up: each
 * schedule's service, and for a volume other apps share, each of those apps too (spec 32.15).
 */
async function backsUpAllOf(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<boolean> {
  const schedules = await services.db
    .selectFrom("backup_schedule")
    .select(["service_id", "kind", "volume_name"])
    .where("destination_id", "=", id)
    .where("workspace_id", "=", actor.workspace.id)
    .execute();
  const rows = new Map<string, Awaited<ReturnType<typeof loadService>>>();
  for (const schedule of schedules) {
    if (!rows.has(schedule.service_id)) {
      rows.set(
        schedule.service_id,
        await loadService(services.db, actor.workspace.id, schedule.service_id),
      );
    }
    const row = rows.get(schedule.service_id);
    // A schedule's service is never gone (its schedules go with it); be safe if it were.
    if (!row) return false;
    if (!actor.access.can("service.backups", serviceTarget(row))) return false;
    if (schedule.kind !== "volume" || !schedule.volume_name) continue;
    for (const sharer of await volumeSharers(services.db, row, schedule.volume_name)) {
      if (!actor.access.can("service.backups", serviceTarget(sharer))) return false;
    }
  }
  return true;
}

/**
 * Backup destinations can't be turned against other people's backups (spec 32.23a): pointing
 * one elsewhere (its provider, address, bucket, region, server key or secrets) or removing it
 * needs the right to back up every service whose schedules use it. The refusal names nothing.
 */
async function requireEveryBackup(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<void> {
  if (await backsUpAllOf(services, actor, id)) return;
  throw new AppError("forbidden", DESTINATION_MESSAGES.othersUseIt);
}

/**
 * An audit log copy stored in a destination goes wherever the destination points, so pointing
 * it somewhere else is for the people who may change that copy (spec 52.5). Without this, the
 * right to manage a destination would be a way to read the audit log.
 */
async function requireCopyRights(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<void> {
  const copy = await services.db
    .selectFrom("audit_copy")
    .select("id")
    .where("destination_id", "=", id)
    .executeTakeFirst();
  if (!copy) return;
  if (actor.access.can("audit.see") && actor.access.can("install-security.manage")) return;
  throw new AppError("forbidden", AUDIT_COPY_MESSAGES.destinationPoints);
}

function duplicate(error: unknown): boolean {
  return (
    (error as { code?: string }).code === "23505" &&
    String((error as { constraint?: string }).constraint ?? "").includes("name")
  );
}

export async function addDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  input: CreateDestinationRequest,
): Promise<DestinationView> {
  await actor.access.require("destinations.manage");
  const id = crypto.randomUUID();
  const place = placeFrom(input);
  const { keys } = keysFrom(place, input);
  const sealed = services.secrets.seal(JSON.stringify(keys), keysContext(actor.workspace.id, id));
  let granted = false;
  try {
    granted = await services.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("backup_destination")
        .values({
          id,
          workspace_id: actor.workspace.id,
          name: input.name,
          ...place,
          keys_sealed: sealed,
          keys_saved_by: actor.personId,
          created_by: actor.personId,
        })
        .execute();
      await recordAudit(trx, services.log, auditActor(actor), {
        action: "backup-destination.added",
        workspaceId: actor.workspace.id,
        target: { kind: "backup_destination", id },
        details: { name: input.name, ...placeDetails(place) },
      });
      // A member who adds a destination has it (32.13).
      return grantToCreator(trx, actor, [destinationTarget(id)]);
    });
  } catch (error) {
    if (duplicate(error)) {
      throw new AppError("conflict", duplicateDestinationMessage(input.name), {
        fields: { name: duplicateDestinationMessage(input.name) },
      });
    }
    throw error;
  }
  if (granted) await refreshAccess(services, actor);
  return one(services, actor.workspace.id, id, actor.access);
}

export async function updateDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  input: UpdateDestinationRequest,
): Promise<DestinationView> {
  const current = await managed(services, actor, id);
  const saved = await savedDestination(services, actor.workspace.id, id);
  const place = changedPlace(saved.place, input);
  const moved = PLACE_COLUMNS.filter((column) => place[column] !== saved.place[column]);
  // A destination whose saved secrets can't be read any more can still be renamed.
  const opened = saved.keys !== null || typesKeys(input);
  const { keys, typed } = opened ? keysFrom(place, input, saved) : { keys: {}, typed: false };
  // Anything but its name says where it points (spec 32.23a).
  if (moved.length > 0 || typed) {
    await requireEveryBackup(services, actor, id);
    await requireCopyRights(services, actor, id);
  }
  const changes: Record<string, unknown> = {};
  if (input.name !== undefined && input.name !== current.name) changes.name = input.name;
  for (const column of moved) changes[column] = place[column];
  // Blank secrets keep the saved ones (spec 17.1); one new S3 key replaces only that one.
  if (typed) {
    changes.keys_sealed = services.secrets.seal(
      JSON.stringify(keys),
      keysContext(actor.workspace.id, id),
    );
    changes.keys_saved_at = new Date();
    changes.keys_saved_by = actor.personId;
  }
  if (Object.keys(changes).length === 0) return current;
  try {
    await services.db
      .updateTable("backup_destination")
      .set({ ...changes, updated_at: new Date() })
      .where("id", "=", id)
      .where("workspace_id", "=", actor.workspace.id)
      .execute();
  } catch (error) {
    if (duplicate(error) && input.name) {
      throw new AppError("conflict", duplicateDestinationMessage(input.name), {
        fields: { name: duplicateDestinationMessage(input.name) },
      });
    }
    throw error;
  }
  await recordAudit(services.db, services.log, auditActor(actor), {
    action: "backup-destination.updated",
    workspaceId: actor.workspace.id,
    target: { kind: "backup_destination", id },
    details: {
      ...(changes.name === undefined ? {} : { name: input.name }),
      ...placeDetails(place, moved),
      keysReplaced: typed,
    },
  });
  return one(services, actor.workspace.id, id, actor.access);
}

export async function deleteDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
): Promise<{ deleted: true; schedulesRemoved: number; message: string }> {
  const current = await managed(services, actor, id);
  // Its schedules go with it, so removing it needs the right to back up what they back up.
  await requireEveryBackup(services, actor, id);
  // A copy of the audit log never stops because its destination went away (spec 52.2).
  const copy = await services.db
    .selectFrom("audit_copy")
    .select("id")
    .where("destination_id", "=", id)
    .executeTakeFirst();
  if (copy) throw new AppError("conflict", AUDIT_COPY_MESSAGES.destinationInUse);
  const removed = await removeDestination(services, actor, id, current.name).catch((error) => {
    // A copy that was added a moment after the look above: the same refusal, not an error.
    const refused = error as { code?: string; constraint?: string };
    if (refused.code === "23503" && String(refused.constraint ?? "").includes("audit_copy")) {
      throw new AppError("conflict", AUDIT_COPY_MESSAGES.destinationInUse);
    }
    throw error;
  });
  // Only the schedules of services the person can see are counted to them (32.13).
  const seen = removed === 0 ? 0 : current.schedules;
  return { deleted: true, schedulesRemoved: seen, message: destinationDeletedMessage(seen) };
}

/** Deletes a destination with its schedules, and says how many schedules went with it. */
function removeDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  name: string,
): Promise<number> {
  return services.db.transaction().execute(async (trx) => {
    const schedules = await trx
      .selectFrom("backup_schedule")
      .select("id")
      .where("destination_id", "=", id)
      .where("workspace_id", "=", actor.workspace.id)
      .execute();
    for (const schedule of schedules) await cancelWaitingRuns(trx, schedule.id);
    // Its schedules go with it (ON DELETE CASCADE); the files stay where they are (spec 17.1).
    await trx
      .deleteFrom("backup_destination")
      .where("id", "=", id)
      .where("workspace_id", "=", actor.workspace.id)
      .execute();
    await recordAudit(trx, services.log, auditActor(actor), {
      action: "backup-destination.deleted",
      workspaceId: actor.workspace.id,
      target: { kind: "backup_destination", id },
      details: { name, schedulesRemoved: schedules.length },
    });
    return schedules.length;
  });
}

async function savedDestination(
  services: ControlServices,
  workspaceId: string,
  id: string,
): Promise<{ place: DestinationPlace; keys: DestinationKeys | null }> {
  const { keys_sealed: sealed, ...place } = await services.db
    .selectFrom("backup_destination")
    .select([...PLACE_COLUMNS, "keys_sealed"])
    .where("id", "=", id)
    .where("workspace_id", "=", workspaceId)
    .executeTakeFirstOrThrow();
  return { place, keys: openKeys(services, workspaceId, id, sealed) };
}

function openKeys(
  services: ControlServices,
  workspaceId: string,
  id: string,
  sealed: string,
): DestinationKeys | null {
  const opened = services.secrets.open(sealed, keysContext(workspaceId, id));
  if (!opened.ok) return null;
  return JSON.parse(opened.value) as DestinationKeys;
}

export interface LoadedDestination {
  id: string;
  name: string;
  bucket: string;
  runner: RunnerDestination;
}

/**
 * A destination with its keys, for a runner. Only ever the workspace's own (spec 22.4 rule 1);
 * never sent to a browser or the model.
 */
export async function loadDestination(
  services: ControlServices,
  workspaceId: string,
  id: string,
): Promise<LoadedDestination> {
  if (!isOurId(id)) throw new AppError("not_found", NOT_FOUND);
  const row = await services.db
    .selectFrom("backup_destination")
    .select(["id", "name", ...PLACE_COLUMNS, "keys_sealed"])
    .where("id", "=", id)
    .where("workspace_id", "=", workspaceId)
    .executeTakeFirst();
  if (!row) throw new AppError("not_found", NOT_FOUND);
  const keys = openKeys(services, workspaceId, id, row.keys_sealed);
  if (!keys) throw new AppError("conflict", DESTINATION_MESSAGES.keysUnreadable);
  return {
    id: row.id,
    name: row.name,
    bucket: row.bucket,
    runner: runnerDestination(row, keys),
  };
}

export interface DestinationChoice {
  id: string;
  name: string;
  bucket: string;
  kind: DestinationKind;
  providerLabel: string;
}

/** Destinations a schedule may pick, by name: the ones the person was given (32.13). */
export async function destinationChoices(
  services: ControlServices,
  actor: WorkspaceActor,
): Promise<DestinationChoice[]> {
  const rows = (
    await services.db
      .selectFrom("backup_destination")
      .select(["id", "name", "bucket", "provider"])
      .where("workspace_id", "=", actor.workspace.id)
      .orderBy(sql`lower(name)`)
      .execute()
  ).filter((row) => actor.access.can("destination.see", destinationTarget(row.id)));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    bucket: row.bucket,
    kind: destinationKind(row.provider),
    providerLabel: PROVIDER_PRESETS[row.provider].label,
  }));
}

interface TestTarget {
  target: string;
  name: string;
  /** The Nearzero host, testing for a workspace that doesn't use it: public endpoints only. */
  publicOnly?: boolean;
}

/**
 * The server a Test runs on: the one asked for, when the person can reach it; else the Nearzero
 * host for people who may use it, then their other connected servers, by name; else (a
 * workspace with no server of its own, R3-49) the Nearzero host, for endpoints on the public
 * internet only.
 */
async function testTarget(
  services: ControlServices,
  actor: WorkspaceActor,
  serverId: string | undefined,
): Promise<TestTarget> {
  const online = (target: string) => services.runners.isOnline(target);
  if (serverId === HOST_TARGET) {
    await actor.access.require("host.use");
    if (!online(HOST_TARGET)) throw new AppError("conflict", DESTINATION_MESSAGES.noServer);
    return { target: HOST_TARGET, name: "Nearzero host" };
  }
  if (serverId) {
    await actor.access.require("server.see", { kind: "server", id: serverId });
    const row = await services.db
      .selectFrom("server")
      .select(["id", "name"])
      .where("id", "=", serverId)
      .where("workspace_id", "=", actor.workspace.id)
      .executeTakeFirst();
    if (!row || !online(row.id)) throw new AppError("conflict", DESTINATION_MESSAGES.noServer);
    return { target: row.id, name: row.name };
  }
  if (actor.access.can("host.use") && online(HOST_TARGET)) {
    return { target: HOST_TARGET, name: "Nearzero host" };
  }
  const rows = await services.db
    .selectFrom("server")
    .select(["id", "name"])
    .where("workspace_id", "=", actor.workspace.id)
    .orderBy(sql`lower(name)`)
    .execute();
  for (const row of rows) {
    if (!actor.access.can("server.see", { kind: "server", id: row.id })) continue;
    if (online(row.id)) return { target: row.id, name: row.name };
  }
  if (online(HOST_TARGET)) return { target: HOST_TARGET, name: "Nearzero host", publicOnly: true };
  throw new AppError("conflict", DESTINATION_MESSAGES.noServer);
}

/** Names a test from the Nearzero host may reach, or why it may not (see {@link TestTarget}). */
async function pinned(
  where: TestTarget,
  host: string,
): Promise<{ pins: { host: string; address: string }[] } | { refused: string }> {
  if (!where.publicOnly) return { pins: [] };
  const checked = await publicHost(host);
  return checked.ok
    ? { pins: checked.pinned }
    : { refused: destinationNotPublicMessage(checked.host) };
}

function errorWords(error: unknown): string | null {
  return error instanceof RunnerCommandError || error instanceof AppError ? error.message : null;
}

/** Tries a destination from the chosen server, and says how it went (spec 17.1, 59.6). */
async function runTest(
  services: ControlServices,
  where: TestTarget,
  place: DestinationPlace,
  keys: DestinationKeys,
): Promise<TestResult> {
  const kind = destinationKind(place.provider);
  const failed = (detail: string | null): TestResult => ({
    ok: false,
    message: destinationTestFailed(kind),
    detail,
    server: where.name,
  });
  const allowed = await pinned(where, hostOf(place));
  if ("refused" in allowed) return failed(allowed.refused);
  try {
    await services.runners.command(
      where.target,
      "backup.test",
      {
        destination: runnerDestination(place, keys),
        timeoutSeconds: 10,
        pinnedHosts: allowed.pins,
      },
      // The test itself gets 10 seconds a step; a server's first also fetches the helper.
      { timeoutMs: 180_000 },
    );
    return {
      ok: true,
      message: destinationTestOk(place.bucket, kind),
      detail: null,
      server: where.name,
    };
  } catch (error) {
    return failed(runnerTooOld(place.provider, error) ?? errorWords(error));
  }
}

export interface TestResult {
  ok: boolean;
  message: string;
  /** What the store said, for the person to act on. Never contains the keys. */
  detail: string | null;
  server: string;
}

/**
 * Test connection with the dialog's typed values, before anything is saved (spec 17.1). Blank
 * secrets on an edit use the destination's saved ones; nothing typed is stored or logged.
 */
export async function testDestinationValues(
  services: ControlServices,
  actor: WorkspaceActor,
  input: TestDestinationValuesRequest,
): Promise<TestResult> {
  await actor.access.require("destinations.manage");
  let saved: { place: DestinationPlace; keys: DestinationKeys | null } | undefined;
  if (input.destinationId) {
    await managed(services, actor, input.destinationId);
    saved = await savedDestination(services, actor.workspace.id, input.destinationId);
    if (destinationKind(saved.place.provider) !== destinationKind(input.provider)) {
      throw new AppError("invalid_request", DESTINATION_MESSAGES.kindStays, {
        fields: { provider: DESTINATION_MESSAGES.kindStays },
      });
    }
  }
  const place = placeFrom(input, saved?.place);
  const { keys } = keysFrom(place, input, saved);
  // Its saved keys go only where it points, unless the person may point it elsewhere.
  if (
    input.destinationId &&
    saved &&
    usesSaved(keys, saved.keys) &&
    !samePlace(place, saved.place)
  ) {
    await requireEveryBackup(services, actor, input.destinationId);
  }
  const where = await testTarget(services, actor, input.serverId);
  return runTest(services, where, place, keys);
}

/** Whether any of these secrets is a saved one. */
function usesSaved(keys: DestinationKeys, saved: DestinationKeys | null): boolean {
  return Object.entries(keys).some(
    ([name, value]) => saved?.[name as keyof DestinationKeys] === value,
  );
}

export interface HostKeyResult {
  /** As it is saved with the destination: "ssh-ed25519 AAAA…". */
  hostKey: string;
  view: HostKeyView;
  server: string;
}

/**
 * Reads an SFTP server's own key (spec 59.4), so the person can check it before any user name or
 * password goes there. Nothing is saved.
 */
export async function readHostKey(
  services: ControlServices,
  actor: WorkspaceActor,
  input: ReadHostKeyRequest,
): Promise<HostKeyResult> {
  await actor.access.require("destinations.manage");
  const where = await testTarget(services, actor, input.serverId);
  const allowed = await pinned(where, input.host);
  if ("refused" in allowed) {
    throw new AppError("invalid_request", allowed.refused, { fields: { host: allowed.refused } });
  }
  let answer: HostKeyAnswer;
  try {
    answer = (await services.runners.command(
      where.target,
      "backup.host-key",
      {
        host: input.host,
        port: input.port,
        address: allowed.pins[0]?.address ?? null,
        timeoutSeconds: 10,
      },
      { timeoutMs: 20_000 },
    )) as HostKeyAnswer;
  } catch (error) {
    if (error instanceof RunnerCommandError && error.runnerCode === "unsupported") {
      throw new AppError("conflict", oldRunnerMessage("backups to this kind of storage"));
    }
    if (error instanceof RunnerCommandError && error.runnerCode === "failed") {
      throw new AppError("invalid_request", error.message, { fields: { host: error.message } });
    }
    throw error;
  }
  const hostKey = `${answer.type} ${answer.key}`;
  return { hostKey, view: hostKeyView(hostKey), server: where.name };
}

export async function testDestination(
  services: ControlServices,
  actor: WorkspaceActor,
  id: string,
  serverId?: string,
): Promise<TestResult> {
  await one(services, actor.workspace.id, id, actor.access);
  await requireSight(actor);
  const { place, keys } = await savedDestination(services, actor.workspace.id, id);
  if (!keys) throw new AppError("conflict", DESTINATION_MESSAGES.keysUnreadable);
  const where = await testTarget(services, actor, serverId);
  return runTest(services, where, place, keys);
}
