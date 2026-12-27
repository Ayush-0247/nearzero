import {
  type BackupProvider,
  type DestinationKind,
  destinationKind,
  PROVIDER_PRESETS,
} from "@nearzero/shared/browser";

/**
 * What the destination dialog asks for each kind of storage, and what it sends (spec 59.1). Only
 * what a place needs is asked: where a provider's endpoint follows from the region, only the
 * region is; where the region never matters, it isn't there.
 */

/** Everything the dialog can hold, as typed; a field of another kind is left alone. */
export type DestinationValues = Partial<
  Record<
    | "name"
    | "endpoint"
    | "bucket"
    | "region"
    | "accessKeyId"
    | "secretAccessKey"
    | "account"
    | "container"
    | "accountKey"
    | "host"
    | "port"
    | "user"
    | "folder"
    | "signIn"
    | "password"
    | "privateKey"
    | "hostKey",
    string
  >
>;

export interface ShownFields {
  kind: DestinationKind;
  endpoint: boolean;
  region: boolean;
}

/** The endpoint that goes with a region; null where the endpoint is asked for. */
export function endpointFor(provider: BackupProvider, region: string): string | null {
  const preset = PROVIDER_PRESETS[provider];
  if (preset.endpointOf) return preset.endpointOf.replace("{region}", region.trim().toLowerCase());
  return preset.hides?.includes("endpoint") ? preset.endpoint : null;
}

/**
 * Which of the S3 fields are asked. `saved` is a destination being edited: an endpoint or region
 * that isn't the one its provider's fields would give is shown, so it can be seen and changed.
 */
export function shownFields(
  provider: BackupProvider,
  saved?: { endpoint: string; region: string },
): ShownFields {
  const kind = destinationKind(provider);
  if (kind !== "s3") return { kind, endpoint: false, region: false };
  const own = endpointFor(provider, saved?.region ?? "");
  return {
    kind,
    endpoint: own === null || (saved !== undefined && saved.endpoint !== own),
    region:
      !PROVIDER_PRESETS[provider].hides?.includes("region") ||
      (saved !== undefined && saved.region !== "auto"),
  };
}

/**
 * An endpoint as people paste it: without https:// (as Backblaze shows it), with a slash at the
 * end, or, from Cloudflare, with the bucket on the end, which then fills the Bucket field.
 */
export function tidyEndpoint(
  provider: BackupProvider,
  typed: string,
  bucket: string,
): { endpoint: string; bucket: string } {
  let endpoint = typed.trim();
  if (endpoint === "") return { endpoint, bucket };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint)) endpoint = `https://${endpoint}`;
  endpoint = endpoint.replace(/\/+$/, "");
  if (provider !== "cloudflare-r2") return { endpoint, bucket };
  const [, base, last] = /^(https?:\/\/[^/?#]+)\/([^/?#]+)$/i.exec(endpoint) ?? [];
  if (!base || !last || (bucket.trim() !== "" && bucket.trim() !== last)) {
    return { endpoint, bucket };
  }
  return { endpoint: base, bucket: last };
}

/** A region that has to be named, because the address is made from it; null: it's fine. */
export function regionMissing(provider: BackupProvider, region: string): string | null {
  const preset = PROVIDER_PRESETS[provider];
  if (!preset.endpointOf) return null;
  const typed = region.trim().toLowerCase();
  return typed === "" || typed === "auto"
    ? `Enter the bucket's region, like ${preset.region}.`
    : null;
}

/** The server a key was checked for. A key never carries over to another address. */
export function serverName(host: string, port: string): string {
  return `${host.trim().toLowerCase().replace(/\.$/, "")}:${port.trim() || "22"}`;
}

/** The request's own fields for a kind; those of the other kinds are never sent. */
export function destinationBody(
  provider: BackupProvider,
  values: DestinationValues,
  shown: ShownFields,
): Record<string, unknown> {
  const text = (name: keyof DestinationValues) => (values[name] ?? "").trim();
  if (shown.kind === "azure") {
    return {
      provider,
      account: text("account"),
      container: text("container"),
      accountKey: text("accountKey"),
    };
  }
  if (shown.kind === "sftp") {
    const byKey = values.signIn === "key";
    return {
      provider,
      host: text("host"),
      port: text("port") || "22",
      user: text("user"),
      folder: text("folder"),
      // As typed: a password can start or end with a space.
      password: byKey ? "" : (values.password ?? ""),
      privateKey: byKey ? (values.privateKey ?? "") : "",
      hostKey: text("hostKey"),
    };
  }
  const typed = shown.region ? text("region") : "";
  // Where the address is made from the region, both are written the way the provider does.
  const region = (PROVIDER_PRESETS[provider].endpointOf ? typed.toLowerCase() : typed) || "auto";
  return {
    provider,
    endpoint: shown.endpoint ? text("endpoint") : (endpointFor(provider, region) ?? ""),
    bucket: text("bucket"),
    region,
    accessKeyId: text("accessKeyId"),
    secretAccessKey: text("secretAccessKey"),
  };
}
