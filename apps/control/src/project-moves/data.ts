import {
  type DataMeasure,
  type MeasuredStack,
  type MeasuredVolume,
  MOVE_LABEL,
  MOVE_SERVICE_LABEL,
  MOVE_TRANSFER_LABEL,
  PRIVATE_NETWORK,
} from "@nearzero/shared";
import { discoverVolumes, otherServicesVolumes, savedVolumes } from "../backups/volumes.ts";
import { stackVariables } from "../compose-runtime/deploy.ts";
import {
  definitionsOf,
  interpolateModel,
  type Model,
  parseComposeFile,
  servicesOf,
  volumeEntry,
} from "../compose-runtime/model.ts";
import { isSocketPath, placeOf } from "../compose-runtime/privileged.ts";
import { composeSourceOf } from "../compose-runtime/source.ts";
import type { MovePiece } from "../db/schema.ts";
import { RunnerCommandError, targetOf } from "../runners/hub.ts";
import { readAppSettings } from "../service-runtime/app-settings.ts";
import type { ServiceRow } from "../services/records.ts";
import type { ControlServices } from "../services.ts";

/** What a copied service takes with it, and what stays behind with the reason (spec 55.3). */

export interface LeftBehind {
  service: string;
  what: string;
  reason: string;
}

export const LEFT_BEHIND = {
  folder: "A folder of the server itself isn't copied. Copy it there yourself if the app needs it.",
  outside: "It is kept outside the stack, so other things may use it.",
  storage: "It is kept on other storage. Check that the new server can reach it.",
  unnamed: "It has no name, so a new container starts with an empty one.",
  network:
    "It is a Docker network made outside the stack. Make one with this name on the new server first.",
} as const;

/** The name Docker gives a volume nobody named. */
const UNNAMED = /^[0-9a-f]{64}$/;

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A stack's Compose file with its variables filled in, and the folder its paths start from: the
 * pasted one, or a repository's as it was last deployed.
 */
async function composeFileOf(
  services: ControlServices,
  row: ServiceRow,
): Promise<{ model: Model; folder: string } | null> {
  const source = composeSourceOf(row.settings);
  const deployed = await services.db
    .selectFrom("compose_stack")
    .select(["compose_file", "project_directory"])
    .where("service_id", "=", row.id)
    .executeTakeFirst();
  const text = source?.type === "raw" ? source.composeFile : deployed?.compose_file;
  const parsed = text ? parseComposeFile(text) : null;
  if (!parsed?.ok) return null;
  const folder = deployed?.project_directory ?? "";
  const known = await stackVariables(services, row.id);
  const values = new Map(known.ok ? known.variables.map(({ name, value }) => [name, value]) : []);
  try {
    if (known.ok) {
      const model = interpolateModel(parsed.model, (name) => values.get(name)) as Model;
      return { model, folder };
    }
  } catch {
    // They make the file longer than Nearzero reads.
  }
  // Without its variables a path that uses one is shown as it is written.
  return { model: parsed.model, folder };
}

/** Paths every server has for itself: nothing of the app's is kept there. */
const SYSTEM_PATH = /^\/(proc|sys|dev|etc\/(localtime|timezone))(\/|$)/;

/** What a stack uses of its server that isn't in its own folder: folders, and shared networks. */
async function outsideStack(
  services: ControlServices,
  row: ServiceRow,
): Promise<{ folders: string[]; networks: string[] }> {
  const file = await composeFileOf(services, row);
  if (!file) return { folders: [], networks: [] };
  const context = { root: "", projectDirectory: file.folder, appName: row.app_name };
  const folders = new Set<string>();
  const joined = new Set<string>();
  for (const [, service] of servicesOf(file.model)) {
    const definitions = definitionsOf(file.model, service);
    for (const { volumes } of definitions) {
      for (const raw of Array.isArray(volumes) ? volumes : []) {
        const { type, source } = volumeEntry(raw);
        if (type !== "bind" || !source) continue;
        if (SYSTEM_PATH.test(source) || (source !== "/" && isSocketPath(source))) continue;
        if (source.includes("$") || !placeOf(source, context).inside) folders.add(source);
      }
    }
    const networks = definitions.flatMap((definition) =>
      Array.isArray(definition.networks)
        ? definition.networks.map(String)
        : isMap(definition.networks)
          ? Object.keys(definition.networks)
          : [],
    );
    for (const key of networks.length > 0 ? networks : ["default"]) joined.add(key);
  }
  const networks = new Set<string>();
  for (const [key, value] of Object.entries(
    isMap(file.model.networks) ? file.model.networks : {},
  )) {
    if (!isMap(value) || !value.external || !joined.has(key)) continue;
    const older = isMap(value.external) ? value.external.name : undefined;
    const name = [value.name, older].find((item) => typeof item === "string" && item !== "") ?? key;
    if (name !== PRIVATE_NETWORK) networks.add(String(name));
  }
  return { folders: [...folders], networks: [...networks] };
}

export interface ServiceData {
  volumes: string[];
  /** A Compose stack's own folder, where its `./` mounts live. */
  stack: string | null;
  leftBehind: LeftBehind[];
  /** Apps outside the project that mount one of these volumes too. */
  sharedOutside: string[];
  /** False when its server couldn't say what the service has there. */
  asked: boolean;
}

export async function dataOf(
  services: ControlServices,
  row: ServiceRow,
  projectId: string,
): Promise<ServiceData> {
  const found = await discoverVolumes(services, row);
  const leftBehind: LeftBehind[] = [];
  const leave = (what: string, reason: string) =>
    leftBehind.push({ service: row.name, what, reason });
  const saved = new Set(savedVolumes(row));
  const volumes: string[] = [];
  for (const volume of found.volumes) {
    if (UNNAMED.test(volume.name)) {
      leave(volume.paths[0] ?? "A volume", LEFT_BEHIND.unnamed);
      continue;
    }
    // An app or a database starts with the volumes its settings name, and no others.
    if (row.kind === "compose" || saved.has(volume.name)) volumes.push(volume.name);
  }
  for (const volume of found.excluded) {
    if (row.kind === "compose" || saved.has(volume.name)) leave(volume.name, LEFT_BEHIND.outside);
  }
  if (row.kind === "application") {
    for (const mount of readAppSettings(row.settings).mounts) {
      if (mount.type === "bind") leave(mount.hostPath, LEFT_BEHIND.folder);
    }
  }
  if (row.kind === "compose") {
    const outside = await outsideStack(services, row);
    for (const folder of outside.folders) leave(folder, LEFT_BEHIND.folder);
    for (const network of outside.networks) leave(network, LEFT_BEHIND.network);
  }
  let sharedOutside: string[] = [];
  if (found.volumes.some((volume) => volume.shared && volumes.includes(volume.name))) {
    const claims = await otherServicesVolumes(services.db, row);
    sharedOutside = volumes.filter((name) =>
      (claims.shared.get(name) ?? []).some((sharer) => sharer.project_id !== projectId),
    );
  }
  return {
    volumes,
    stack: row.kind === "compose" ? row.app_name : null,
    leftBehind,
    sharedOutside,
    asked: found.checkedServer,
  };
}

/** A server's runner is from before moves; setup or the daily update brings the new one. */
export class RunnerTooOld extends Error {}

export async function measureOn(
  services: ControlServices,
  serverId: string | null,
  volumes: readonly string[],
  stacks: readonly string[],
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{
  volumes: Map<string, MeasuredVolume>;
  stacks: Map<string, MeasuredStack>;
  freeBytes: number | null;
}> {
  let answer: DataMeasure;
  try {
    answer = (await services.runners.command(
      targetOf(serverId),
      "data.measure",
      { volumes: [...new Set(volumes)], stacks: [...new Set(stacks)] },
      {
        timeoutMs: options.timeoutMs ?? 5 * 60_000,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )) as DataMeasure;
  } catch (error) {
    if (error instanceof RunnerCommandError && error.runnerCode === "unsupported") {
      throw new RunnerTooOld();
    }
    throw error;
  }
  return {
    volumes: new Map(answer.volumes.map((volume) => [volume.name, volume])),
    stacks: new Map(answer.stacks.map((stack) => [stack.project, stack])),
    freeBytes: answer.freeBytes,
  };
}

export type Measured = Awaited<ReturnType<typeof measureOn>>;

/**
 * The pieces to copy, each once: a volume two apps of the project share goes with the first.
 * What isn't on the server (a service never deployed) has nothing to copy.
 */
export function piecesFrom(
  data: ServiceData,
  service: string,
  measured: Measured,
  taken: Set<string>,
): { pieces: MovePiece[]; leftBehind: LeftBehind[] } {
  const pieces: MovePiece[] = [];
  const leftBehind: LeftBehind[] = [];
  for (const name of data.volumes) {
    const volume = measured.volumes.get(name);
    if (!volume?.exists || taken.has(name)) continue;
    if (volume.elsewhere) {
      leftBehind.push({ service, what: name, reason: LEFT_BEHIND.storage });
      continue;
    }
    taken.add(name);
    const {
      [MOVE_LABEL]: _move,
      [MOVE_SERVICE_LABEL]: _service,
      [MOVE_TRANSFER_LABEL]: _transfer,
      ...labels
    } = volume.labels;
    pieces.push({
      place: { type: "volume", name },
      labels,
      bytes: volume.bytes,
      copied: false,
    });
  }
  const stack = data.stack ? measured.stacks.get(data.stack) : undefined;
  if (stack?.exists) {
    pieces.push({
      place: { type: "stack", project: stack.project },
      labels: {},
      bytes: stack.bytes,
      copied: false,
    });
  }
  return { pieces, leftBehind };
}

/** Bytes of a copy; null when a server couldn't say for any of it. */
export function bytesOf(pieces: readonly { bytes: number | null }[]): number | null {
  if (pieces.some((piece) => piece.bytes === null)) return null;
  return pieces.reduce((sum, piece) => sum + (piece.bytes ?? 0), 0);
}

/** The largest piece waits on the disk beside what is already unpacked, so it counts twice. */
export function roomNeeded(pieces: readonly { bytes: number | null }[]): number {
  const sizes = pieces.map((piece) => piece.bytes ?? 0);
  return sizes.reduce((sum, bytes) => sum + bytes, 0) + Math.max(0, ...sizes);
}
