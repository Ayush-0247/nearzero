import {
  AppError,
  azureEndpoint,
  type BackupProvider,
  type CreateDestinationRequest,
  DESTINATION_MESSAGES,
  type DestinationKind,
  destinationKind,
  HOST_KEY_TYPES,
  isS3Provider,
  needsNewRunner,
  type RunnerDestination,
  signingRegion,
  type TestDestinationValuesRequest,
  type UpdateDestinationRequest,
} from "@nearzero/shared";
import { RunnerCommandError } from "../runners/hub.ts";
import { fingerprintOf, publicBlobOfPrivateKey } from "../ssh-keys/format.ts";

/**
 * Where a backup destination points and what opens it, for each kind of storage (spec 17.1, 59).
 * One table keeps them all: for Azure, `endpoint` is the account's address and `bucket` the
 * container; for an SFTP server, `endpoint` is sftp://host:port and `bucket` the folder.
 */

export interface DestinationPlace {
  provider: BackupProvider;
  endpoint: string;
  bucket: string;
  region: string;
  sftp_user: string | null;
  /** The server's own key ("ssh-ed25519 AAAA…"), as a person checked it. */
  host_key: string | null;
}

export const PLACE_COLUMNS = [
  "provider",
  "endpoint",
  "bucket",
  "region",
  "sftp_user",
  "host_key",
] as const satisfies readonly (keyof DestinationPlace)[];

/** What is sealed: only the fields of the destination's own kind. */
export interface DestinationKeys {
  accessKeyId?: string;
  secretAccessKey?: string;
  accountKey?: string;
  password?: string;
  privateKey?: string;
}

type Typed = CreateDestinationRequest | TestDestinationValuesRequest;

function refuse(field: string, message: string): AppError {
  return new AppError("invalid_request", message, { fields: { [field]: message } });
}

function sftpEndpoint(host: string, port: number): string {
  return `sftp://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The host and port of an sftp:// endpoint this file wrote. */
export function sftpServer(endpoint: string): { host: string; port: number } {
  const [, bracketed, plain, port] =
    /^sftp:\/\/(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(endpoint) ?? [];
  return { host: bracketed ?? plain ?? "", port: Number(port ?? 22) };
}

function azureAccount(endpoint: string): string {
  return /^https:\/\/([a-z0-9]+)\./.exec(endpoint)?.[1] ?? "";
}

/** The host a destination is reached at. */
export function hostOf(place: Pick<DestinationPlace, "provider" | "endpoint">): string {
  return place.provider === "sftp"
    ? sftpServer(place.endpoint).host
    : new URL(place.endpoint).hostname.replace(/^\[|\]$/g, "");
}

/** The key's own type is the one it says, so a mistyped line never becomes a check of nothing. */
function checkedHostKey(value: string): string {
  const [type = "", body = ""] = value.split(" ");
  const blob = Buffer.from(body, "base64");
  const length = blob.length >= 4 ? blob.readUInt32BE(0) : 0;
  if (blob.subarray(4, 4 + length).toString("latin1") !== type) {
    throw refuse("hostKey", DESTINATION_MESSAGES.hostKeyFirst);
  }
  return value;
}

/** Typed values as they are kept. `saved`: the destination being edited, for what is left blank. */
export function placeFrom(input: Typed, saved?: DestinationPlace): DestinationPlace {
  if (input.provider === "azure-blob") {
    return {
      provider: input.provider,
      endpoint: azureEndpoint(input.account),
      bucket: input.container,
      region: "auto",
      sftp_user: null,
      host_key: null,
    };
  }
  if (input.provider === "sftp") {
    const endpoint = sftpEndpoint(input.host, input.port);
    const known = saved?.endpoint === endpoint ? saved.host_key : null;
    if (input.hostKey === "" && !known) throw refuse("hostKey", DESTINATION_MESSAGES.hostKeyFirst);
    return {
      provider: input.provider,
      endpoint,
      bucket: input.folder,
      region: "auto",
      sftp_user: input.user,
      host_key: input.hostKey === "" ? known : checkedHostKey(input.hostKey),
    };
  }
  return {
    provider: input.provider,
    endpoint: input.endpoint,
    bucket: input.bucket,
    region: input.region,
    sftp_user: null,
    host_key: null,
  };
}

const FIELDS: Record<DestinationKind, readonly (keyof UpdateDestinationRequest)[]> = {
  s3: ["endpoint", "bucket", "region", "accessKeyId", "secretAccessKey"],
  azure: ["account", "container", "accountKey"],
  sftp: ["host", "port", "user", "folder", "password", "privateKey", "hostKey"],
};

/** A saved destination with the changes asked for. Its kind stays what it is (spec 59.2). */
export function changedPlace(
  saved: DestinationPlace,
  input: UpdateDestinationRequest,
): DestinationPlace {
  const kind = destinationKind(saved.provider);
  if (input.provider && destinationKind(input.provider) !== kind) {
    throw refuse("provider", DESTINATION_MESSAGES.kindStays);
  }
  for (const [other, fields] of Object.entries(FIELDS)) {
    if (other === kind) continue;
    const stray = fields.find((field) => input[field] !== undefined);
    if (stray) throw refuse(stray, DESTINATION_MESSAGES.kindStays);
  }
  if (saved.provider === "azure-blob") {
    return placeFrom({
      provider: "azure-blob",
      account: input.account ?? azureAccount(saved.endpoint),
      container: input.container ?? saved.bucket,
      accountKey: "",
    });
  }
  if (saved.provider === "sftp") {
    const server = sftpServer(saved.endpoint);
    return placeFrom(
      {
        provider: "sftp",
        host: input.host ?? server.host,
        port: input.port ?? server.port,
        user: input.user ?? saved.sftp_user ?? "",
        folder: input.folder ?? saved.bucket,
        hostKey: input.hostKey ?? "",
        password: "",
        privateKey: "",
      },
      saved,
    );
  }
  return {
    ...saved,
    ...(input.provider && isS3Provider(input.provider) ? { provider: input.provider } : {}),
    ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    ...(input.bucket === undefined ? {} : { bucket: input.bucket }),
    ...(input.region === undefined ? {} : { region: input.region }),
  };
}

export function samePlace(a: DestinationPlace, b: DestinationPlace): boolean {
  return PLACE_COLUMNS.every((column) => a[column] === b[column]);
}

/** Whether any secret was typed. */
export function typesKeys(input: Partial<Record<keyof DestinationKeys, string | undefined>>) {
  return [
    input.accessKeyId,
    input.secretAccessKey,
    input.accountKey,
    input.password,
    input.privateKey,
  ].some(Boolean);
}

export interface TypedKeys {
  keys: DestinationKeys;
  /** Something was typed, so there is something new to save. */
  typed: boolean;
}

/**
 * The secrets a destination is opened with: what was typed, and the saved ones for what was left
 * blank. `saved` is null when the saved ones can't be read any more, and left out for a
 * destination that isn't saved yet.
 */
export function keysFrom(
  place: DestinationPlace,
  input: Partial<Record<keyof DestinationKeys, string | undefined>>,
  saved?: { place: DestinationPlace; keys: DestinationKeys | null },
): TypedKeys {
  const kind = destinationKind(place.provider);
  const missing = (field: keyof DestinationKeys, message: string) =>
    refuse(field, saved && saved.keys === null ? DESTINATION_MESSAGES.keysUnreadable : message);
  if (kind === "sftp") {
    const password = input.password ?? "";
    const privateKey = input.privateKey ?? "";
    if (password !== "" && privateKey !== "") {
      throw refuse("password", "Use a password or a private key, not both.");
    }
    if (privateKey !== "") {
      publicBlobOfPrivateKey(privateKey);
      return { keys: { privateKey }, typed: true };
    }
    if (password !== "") return { keys: { password }, typed: true };
    if (!saved?.keys) throw missing("password", DESTINATION_MESSAGES.passwordOrKey);
    // A password is told to the server it signs in to, so a saved one goes to its own only.
    const elsewhere =
      place.endpoint !== saved.place.endpoint || place.host_key !== saved.place.host_key;
    if (elsewhere && saved.keys.password) {
      throw refuse("password", DESTINATION_MESSAGES.passwordAgain);
    }
    return { keys: saved.keys, typed: false };
  }
  if (kind === "azure") {
    const accountKey = input.accountKey || saved?.keys?.accountKey;
    if (!accountKey) throw missing("accountKey", "Paste the account key.");
    return { keys: { accountKey }, typed: Boolean(input.accountKey) };
  }
  const accessKeyId = input.accessKeyId || saved?.keys?.accessKeyId;
  if (!accessKeyId) throw missing("accessKeyId", "Paste the access key ID.");
  const secretAccessKey = input.secretAccessKey || saved?.keys?.secretAccessKey;
  if (!secretAccessKey) throw missing("secretAccessKey", "Paste the secret access key.");
  return {
    keys: { accessKeyId, secretAccessKey },
    typed: Boolean(input.accessKeyId || input.secretAccessKey),
  };
}

/** The destination as a runner gets it. */
export function runnerDestination(
  place: DestinationPlace,
  keys: DestinationKeys,
): RunnerDestination {
  if (place.provider === "azure-blob") {
    return {
      provider: place.provider,
      account: azureAccount(place.endpoint),
      container: place.bucket,
      accountKey: keys.accountKey ?? "",
    };
  }
  if (place.provider === "sftp") {
    return {
      provider: place.provider,
      ...sftpServer(place.endpoint),
      user: place.sftp_user ?? "",
      folder: place.bucket,
      password: keys.password ?? null,
      privateKey: keys.privateKey ?? null,
      hostKey: place.host_key ?? "",
    };
  }
  return {
    provider: place.provider,
    endpoint: place.endpoint,
    bucket: place.bucket,
    region: signingRegion(place.provider, place.endpoint, place.region),
    accessKeyId: keys.accessKeyId ?? "",
    secretAccessKey: keys.secretAccessKey ?? "",
  };
}

export interface HostKeyView {
  /** "ED25519", as people know it. */
  type: string;
  /** SHA256:…, as ssh and ssh-keygen print it. */
  fingerprint: string;
}

export function hostKeyView(hostKey: string): HostKeyView {
  const [type = "", body = ""] = hostKey.split(" ");
  return {
    type: HOST_KEY_TYPES[type] ?? type,
    fingerprint: fingerprintOf(Buffer.from(body, "base64")),
  };
}

export interface SftpView {
  host: string;
  port: number;
  user: string;
  folder: string;
  signIn: "password" | "key";
  hostKey: HostKeyView;
}

export interface AzureView {
  account: string;
  container: string;
}

/** The parts only one kind has, for its edit form; null for the other kinds. */
export function kindViews(
  place: DestinationPlace,
  keys: DestinationKeys | null,
): { kind: DestinationKind; sftp: SftpView | null; azure: AzureView | null } {
  const kind = destinationKind(place.provider);
  return {
    kind,
    sftp:
      kind === "sftp"
        ? {
            ...sftpServer(place.endpoint),
            user: place.sftp_user ?? "",
            folder: place.bucket,
            signIn: keys?.privateKey ? "key" : "password",
            hostKey: hostKeyView(place.host_key ?? ""),
          }
        : null,
    azure:
      kind === "azure" ? { account: azureAccount(place.endpoint), container: place.bucket } : null,
  };
}

/** What the audit log says of where a destination points: no secrets, by the names people know. */
export function placeDetails(
  place: DestinationPlace,
  columns: readonly (keyof DestinationPlace)[] = PLACE_COLUMNS,
): Record<string, string> {
  const kind = destinationKind(place.provider);
  const out: Record<string, string> = {};
  for (const column of columns) {
    const value = place[column];
    if (value === null || (column === "region" && kind !== "s3")) continue;
    if (column === "host_key") out.hostKey = hostKeyView(value).fingerprint;
    else if (column === "sftp_user") out.user = value;
    else if (column === "bucket") {
      out[kind === "sftp" ? "folder" : kind === "azure" ? "container" : "bucket"] = value;
    } else if (column === "endpoint" && kind === "azure") out.account = azureAccount(value);
    else if (column === "endpoint" && kind === "sftp") out.server = value.replace("sftp://", "");
    else out[column] = value;
  }
  return out;
}

/** A server whose runner doesn't know a command of this version yet. */
export function oldRunnerMessage(what: string): string {
  return `This server's runner is older than ${what}. It updates itself after Nearzero is upgraded, or use Update runner on the server's page.`;
}

/**
 * A runner from before this kind of storage refuses the whole command with words about its
 * parameters: what a person can do about it instead. Null for any other error.
 */
export function runnerTooOld(provider: BackupProvider, error: unknown): string | null {
  if (!(error instanceof RunnerCommandError) || !needsNewRunner(provider)) return null;
  if (error.runnerCode !== "unsupported" && error.runnerCode !== "invalid") return null;
  return oldRunnerMessage("backups to this kind of storage");
}
