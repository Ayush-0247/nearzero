import { createCipheriv, randomBytes } from "node:crypto";
import {
  type AzureDestination,
  destinationPlace,
  type RunnerDestination,
  type S3Destination,
  type S3Provider,
  type SftpDestination,
} from "@nearzero/shared";
import { HELPER_FILES_DIR, type HelperStep, SCRATCH_PATH } from "./helpers.ts";

/**
 * rclone (spec 25 D5: called by the runner) as helper steps, for S3-compatible stores, Azure Blob
 * Storage and SFTP servers (spec 59). The destination's keys go into a settings file written into
 * the helper before it starts, never on its command line or in its environment.
 */

export const REMOTE = "nearzero";
const CONFIG = `${HELPER_FILES_DIR}/rclone.conf`;
const KNOWN_HOSTS = "known_hosts";

/** rclone's names for the providers of spec 17.1. The ones it doesn't know are "Other". */
export const RCLONE_PROVIDERS: Record<S3Provider, string> = {
  aws: "AWS",
  "cloudflare-r2": "Cloudflare",
  "google-cloud": "GCS",
  "backblaze-b2": "Other",
  digitalocean: "DigitalOcean",
  hetzner: "Other",
  wasabi: "Wasabi",
  scaleway: "Scaleway",
  akamai: "Linode",
  minio: "Minio",
  other: "Other",
};

/** Stores that refuse a request naming an ACL; a new object is private there anyway. */
const WITHOUT_ACL: readonly S3Provider[] = ["google-cloud", "backblaze-b2"];

function line(key: string, value: string): string {
  // Values are single lines; the schemas refuse spaces and line breaks in keys.
  return `${key} = ${value.replace(/[\r\n]/g, "")}`;
}

function s3Config(destination: S3Destination): string[] {
  const region = destination.region && destination.region !== "" ? destination.region : "auto";
  return [
    line("type", "s3"),
    line("provider", RCLONE_PROVIDERS[destination.provider]),
    line("env_auth", "false"),
    line("access_key_id", destination.accessKeyId),
    line("secret_access_key", destination.secretAccessKey),
    line("endpoint", destination.endpoint),
    line("region", region),
    ...(WITHOUT_ACL.includes(destination.provider) ? [] : [line("acl", "private")]),
    // The key may only reach this bucket (spec 17.1); never try to create it.
    line("no_check_bucket", "true"),
  ];
}

function azureConfig(destination: AzureDestination): string[] {
  return [
    line("type", "azureblob"),
    line("account", destination.account),
    line("key", destination.accountKey),
    // A streamed dump has no size beforehand: 50,000 blocks of 32 MB hold 1.5 TB.
    line("chunk_size", "32M"),
    line("upload_concurrency", "2"),
    line("no_check_container", "true"),
  ];
}

/**
 * What a password looks like in rclone's settings file: AES-256-CTR with the key every rclone
 * carries, so this hides it from a glance and nothing more. The file itself is what is protected.
 */
const OBSCURE_KEY = Buffer.from(
  "9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638",
  "hex",
);

export function obscured(password: string, iv: Buffer = randomBytes(16)): string {
  const cipher = createCipheriv("aes-256-ctr", OBSCURE_KEY, iv);
  return Buffer.concat([iv, cipher.update(password, "utf8"), cipher.final()]).toString("base64url");
}

/** The host as an address with a port needs it: an IPv6 one in brackets. */
function bracketed(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** The signatures a server may prove its saved key with: SHA-1 ones never. */
function hostKeyAlgorithms(type: string): string {
  return type === "ssh-rsa" ? "rsa-sha2-512 rsa-sha2-256" : type;
}

function sftpConfig(destination: SftpDestination): string[] {
  const [type = ""] = destination.hostKey.split(" ");
  return [
    line("type", "sftp"),
    line("host", bracketed(destination.host)),
    line("port", String(destination.port)),
    line("user", destination.user),
    ...(destination.password === null ? [] : [line("pass", obscured(destination.password))]),
    // One line, with its line breaks written as \\n.
    ...(destination.privateKey === null
      ? []
      : [line("key_pem", `${destination.privateKey.trim().replace(/\n/g, "\\n")}\\n`)]),
    // Only the server whose key the person checked is ever spoken to (spec 59.4).
    line("known_hosts_file", `${HELPER_FILES_DIR}/${KNOWN_HOSTS}`),
    line("host_key_algorithms", hostKeyAlgorithms(type)),
    // Plain SFTP: no shell on the server is asked for or needed.
    line("shell_type", "none"),
    line("disable_hashcheck", "true"),
    line("set_modtime", "false"),
  ];
}

export function rcloneConfig(destination: RunnerDestination): string {
  const settings =
    destination.provider === "sftp"
      ? sftpConfig(destination)
      : destination.provider === "azure-blob"
        ? azureConfig(destination)
        : s3Config(destination);
  return `${[`[${REMOTE}]`, ...settings].join("\n")}\n`;
}

/** The files a helper needs to reach the destination; their content is secret. */
export function destinationFiles(
  destination: RunnerDestination,
): { name: string; content: string }[] {
  return [
    { name: "rclone.conf", content: rcloneConfig(destination) },
    ...(destination.provider === "sftp"
      ? [
          {
            name: KNOWN_HOSTS,
            content: `[${destination.host}]:${destination.port} ${destination.hostKey}\n`,
          },
        ]
      : []),
  ];
}

/** The bucket, container or folder everything goes into. */
export function destinationRoot(destination: RunnerDestination): string {
  if (destination.provider === "sftp") return destination.folder;
  return destination.provider === "azure-blob" ? destination.container : destination.bucket;
}

/** "the bucket acme-backups", for the log and for what went wrong. */
export function placeOf(destination: RunnerDestination): string {
  return destinationPlace(destination.provider, destinationRoot(destination));
}

export function remote(destination: RunnerDestination, key = ""): string {
  return `${REMOTE}:${destinationRoot(destination)}${key ? `/${key}` : ""}`;
}

/**
 * How a streamed upload is cut up, where that is said on the command line: 32 MB parts, 10,000 at
 * most, hold 312 GB.
 */
export function streamFlags(destination: RunnerDestination): string[] {
  if (destination.provider === "sftp" || destination.provider === "azure-blob") return [];
  return ["--s3-chunk-size", "32M", "--s3-upload-concurrency", "2"];
}

const COMMON = ["--config", CONFIG, "--retries", "3", "--low-level-retries", "5"];

function rcloneStep(
  image: string,
  destination: RunnerDestination,
  title: string,
  args: string[],
  extra: Partial<HelperStep> = {},
): HelperStep {
  return {
    title,
    image,
    argv: ["rclone", ...args, ...COMMON],
    files: destinationFiles(destination),
    ...extra,
  };
}

export function uploadStep(
  image: string,
  destination: RunnerDestination,
  scratch: string,
  file: string,
  key: string,
): HelperStep {
  return rcloneStep(
    image,
    destination,
    `Uploading ${key}`,
    [
      "copyto",
      `${SCRATCH_PATH}/${file}`,
      remote(destination, key),
      "--stats",
      "30s",
      "--stats-one-line",
      "--stats-log-level",
      "NOTICE",
    ],
    { mounts: [{ source: scratch, target: SCRATCH_PATH, readOnly: true }] },
  );
}

export function downloadStep(
  image: string,
  destination: RunnerDestination,
  scratch: string,
  key: string,
  file: string,
): HelperStep {
  return rcloneStep(
    image,
    destination,
    `Downloading ${key}`,
    [
      "copyto",
      remote(destination, key),
      `${SCRATCH_PATH}/${file}`,
      "--stats",
      "30s",
      "--stats-one-line",
      "--stats-log-level",
      "NOTICE",
    ],
    { mounts: [{ source: scratch, target: SCRATCH_PATH }] },
  );
}

/** `rclone lsjson --stat` of a file in the scratch volume: its size, from the program itself. */
export function localStatStep(image: string, scratch: string, file: string): HelperStep {
  return {
    title: `Checking the size of ${file}`,
    image,
    argv: ["rclone", "lsjson", "--stat", `${SCRATCH_PATH}/${file}`, "--config", "/dev/null"],
    mounts: [{ source: scratch, target: SCRATCH_PATH, readOnly: true }],
    captureStdout: true,
  };
}

export function remoteStatStep(
  image: string,
  destination: RunnerDestination,
  key: string,
): HelperStep {
  return rcloneStep(
    image,
    destination,
    `Checking ${key} at the destination`,
    ["lsjson", "--stat", remote(destination, key)],
    { captureStdout: true },
  );
}

export function listStep(
  image: string,
  destination: RunnerDestination,
  prefix: string,
): HelperStep {
  return rcloneStep(
    image,
    destination,
    `Listing ${prefix}`,
    ["lsjson", "--files-only", remote(destination, prefix.replace(/\/$/, ""))],
    { captureStdout: true, okExitCodes: [0, 3] },
  );
}

export function deleteStep(image: string, destination: RunnerDestination, key: string): HelperStep {
  return rcloneStep(image, destination, `Deleting ${key}`, [
    "deletefile",
    remote(destination, key),
  ]);
}

/**
 * Gives a file its real name once it is whole. An SFTP server shows a file while it is still being
 * written, so a dump streams to a name nothing takes for a backup first (spec 59.4).
 */
export function renameStep(
  image: string,
  destination: RunnerDestination,
  from: string,
  to: string,
): HelperStep {
  return rcloneStep(image, destination, `Naming ${to}`, [
    "moveto",
    remote(destination, from),
    remote(destination, to),
  ]);
}

/** The name a dump is streamed to: its own, except where a half-written file would show. */
export function streamedKey(destination: RunnerDestination, key: string): string {
  return destination.provider === "sftp" ? `${key}.partial` : key;
}

type Pin = { host: string; address: string };

/**
 * What a Test does (spec 17.1). A bucket or container is listed. A server is written to: the
 * folder is made if it isn't there, and a small file goes in and out again, as signing in alone
 * says nothing about the folder.
 */
export function testSteps(
  image: string,
  destination: RunnerDestination,
  timeoutSeconds: number,
  pinnedHosts: readonly Pin[] = [],
): HelperStep[] {
  const limits = [
    "--contimeout",
    `${Math.max(1, timeoutSeconds - 2)}s`,
    "--timeout",
    `${timeoutSeconds}s`,
  ];
  const extra: Partial<HelperStep> = {
    timeoutMs: timeoutSeconds * 1000,
    ...(pinnedHosts.length
      ? { extraHosts: pinnedHosts.map((pin) => `${pin.host}:${pin.address}`) }
      : {}),
  };
  if (destination.provider !== "sftp") {
    return [
      rcloneStep(
        image,
        destination,
        `Listing ${placeOf(destination)}`,
        ["lsf", "--max-depth", "1", remote(destination), ...limits],
        { captureStdout: true, ...extra },
      ),
    ];
  }
  const name = `.nearzero-test-${randomBytes(6).toString("hex")}`;
  return [
    rcloneStep(
      image,
      destination,
      `Opening ${placeOf(destination)}`,
      ["mkdir", remote(destination), ...limits],
      extra,
    ),
    rcloneStep(
      image,
      destination,
      "Writing a small file",
      ["copyto", `${HELPER_FILES_DIR}/test`, remote(destination, name), ...limits],
      {
        ...extra,
        files: [
          ...destinationFiles(destination),
          { name: "test", content: "Written by Nearzero to test this folder.\n" },
        ],
      },
    ),
    rcloneStep(
      image,
      destination,
      "Removing it again",
      ["deletefile", remote(destination, name), ...limits],
      extra,
    ),
  ];
}

/** The size in an `rclone lsjson --stat` answer, or null. */
export function statSize(stdout: string): number | null {
  try {
    const parsed = JSON.parse(stdout) as { Size?: unknown; IsDir?: unknown };
    if (parsed.IsDir === true) return null;
    return typeof parsed.Size === "number" ? parsed.Size : null;
  } catch {
    return null;
  }
}

/** The files in an `rclone lsjson` answer, as keys under the prefix. */
export function listedFiles(
  stdout: string,
  prefix: string,
): { key: string; size: number; modifiedAt: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(
      (item): item is { Path: string; Size: number; ModTime: string; IsDir?: boolean } =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { Path?: unknown }).Path === "string" &&
        (item as { IsDir?: unknown }).IsDir !== true,
    )
    .map((item) => ({
      key: `${prefix}${item.Path}`,
      size: typeof item.Size === "number" ? item.Size : 0,
      modifiedAt: typeof item.ModTime === "string" ? item.ModTime : new Date(0).toISOString(),
    }));
}
