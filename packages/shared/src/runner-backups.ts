import { z } from "zod";
import {
  hostKeyProblem,
  S3_PROVIDERS,
  sftpFolderProblem,
  sftpHostProblem,
  sftpUserProblem,
} from "./backup-rules.ts";

/**
 * Runner commands for backups and restores (spec 08 8.3, 17, 23.1, 25 D5: rclone called by the
 * runner). They are part of the runner protocol (runner-protocol.ts spreads them into its
 * command list) and are new command kinds, so older runners answer them with "unsupported".
 *
 * Every step the runner takes for these runs as its own short-lived helper container with its
 * standard input closed, and its exit status is checked before the next step starts (23.1).
 */

/**
 * The helper image: rclone (MIT) on Alpine, whose busybox also gives gzip, tar and wget. Pinned
 * to one release; a runner can be pointed at a mirror with NEARZERO_BACKUP_TOOLS_IMAGE.
 */
export const BACKUP_TOOLS_IMAGE = "rclone/rclone:1.71.2";

/**
 * The label on a backup or restore's own helper containers, naming its run. They mount the
 * volume they copy for a while: Nearzero's own work, never "another service" (C1-11).
 */
export const BACKUP_HELPER_LABEL = "dev.nearzero.backup-run";

/**
 * The label on everything a restore test makes (spec 53.2): its database, data volume and network.
 * A runner that starts removes what an earlier one left behind.
 */
export const RESTORE_TEST_LABEL = "dev.nearzero.restore-test";

/**
 * Whether a container is a backup's helper or a restore test's database. Runners before 1.4.12
 * start helpers from the database's own image, whose labels say they are the service (see
 * NOT_A_SERVICE_LABELS), so what looks for a service's containers leaves these out.
 */
export function isBackupHelper(labels: Readonly<Record<string, string>>): boolean {
  return labels[BACKUP_HELPER_LABEL] !== undefined || labels[RESTORE_TEST_LABEL] !== undefined;
}

const s3Destination = z.object({
  provider: z.enum(S3_PROVIDERS),
  endpoint: z.string().url().max(500),
  bucket: z.string().min(1).max(255),
  region: z.string().max(64).default("auto"),
  accessKeyId: z.string().min(1).max(256),
  secretAccessKey: z.string().min(1).max(512),
});

const azureDestination = z.object({
  provider: z.literal("azure-blob"),
  account: z.string().regex(/^[a-z0-9]{3,24}$/),
  container: z.string().regex(/^[a-z0-9-]{3,63}$/),
  accountKey: z.string().regex(/^[A-Za-z0-9+/]{16,512}={0,2}$/),
});

const ruled = (max: number, problem: (value: string) => string | null) =>
  z
    .string()
    .max(max)
    .refine((value) => problem(value) === null, "Not a value the runner can use.");

const sftpDestination = z
  .object({
    provider: z.literal("sftp"),
    host: ruled(253, sftpHostProblem),
    port: z.number().int().min(1).max(65535),
    user: ruled(128, sftpUserProblem),
    folder: ruled(255, sftpFolderProblem),
    password: z.string().min(1).max(512).nullable(),
    privateKey: z.string().min(1).max(16_384).nullable(),
    /** The server's own key ("ssh-ed25519 AAAA…"). Nothing is sent to a server with another. */
    hostKey: ruled(3_000, hostKeyProblem),
  })
  .refine((value) => value.password !== null || value.privateKey !== null, "Needs a way in.");

/** A destination as the runner gets it. The keys are secrets: never logged, never returned. */
export const runnerDestinationSchema = z.discriminatedUnion("provider", [
  s3Destination,
  azureDestination,
  sftpDestination,
]);
export type RunnerDestination = z.input<typeof runnerDestinationSchema>;
export type S3Destination = z.input<typeof s3Destination>;
export type AzureDestination = z.input<typeof azureDestination>;
export type SftpDestination = z.input<typeof sftpDestination>;

/**
 * A destination's secrets, to cut out of anything a program prints. A private key counts whole and
 * line by line.
 */
export function destinationSecrets(destination: RunnerDestination): string[] {
  if (destination.provider === "azure-blob") return [destination.accountKey];
  if (destination.provider !== "sftp") {
    return [destination.accessKeyId, destination.secretAccessKey];
  }
  const { password, privateKey } = destination;
  return [
    ...(password === null ? [] : [password]),
    ...(privateKey === null
      ? []
      : [
          privateKey,
          ...privateKey
            .split("\n")
            .filter((line) => line.length >= 16 && !line.startsWith("-----")),
        ]),
  ];
}

/**
 * Volumes that are Nearzero's own (spec 22.4 rule 4, 24 G3): the control plane's database, the
 * runner's state and hand-off, the runner link's certificate, the router's certificates, the
 * Railpack builder's cache, and every backup run's and restore test's own volume. No service backs them up or restores over them, whatever its
 * Compose file or saved settings say; the runner refuses them too.
 */
export const RESERVED_VOLUMES: readonly string[] = [
  "nearzero-postgres-data",
  "nearzero-runner-state",
  "nearzero-runner-handoff",
  "nearzero-router-certificates",
  "nearzero-buildkit-state",
  // The runner link's certificate and key (C4-10): a restore over it would cut off every
  // pinned server, and a backup would copy the key out.
  "nearzero-runner-link",
];

/** A run's scratch volume, and the data volume of a restore test's database. */
const SCRATCH_VOLUME = /^nearzero-(?:backup|restore-test)-[0-9a-f-]{36}$/;

export function isReservedVolume(name: string): boolean {
  return RESERVED_VOLUMES.includes(name) || SCRATCH_VOLUME.test(name);
}

const runId = z.string().regex(/^[0-9a-f-]{36}$/);
const containerRef = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const volumeName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/);
/** A key inside the destination: relative, no dot segments. */
const objectKey = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Not a safe key.",
  );
const prefix = z
  .string()
  .min(2)
  .max(1024)
  .refine(
    (value) =>
      value.endsWith("/") &&
      !value.startsWith("/") &&
      value
        .slice(0, -1)
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    "Not a safe prefix.",
  );
const labelFilter = z.array(z.string().min(1).max(512)).max(8);

export const DATABASE_BACKUP_KINDS = [
  "postgres",
  "mysql",
  "mariadb",
  "mongodb",
  "redis",
  "libsql",
] as const;
export type DatabaseBackupKind = (typeof DATABASE_BACKUP_KINDS)[number];

const databaseTarget = {
  runId,
  kind: z.enum(DATABASE_BACKUP_KINDS),
  /** The running database container (its id or name). */
  container: containerRef,
  /** The database to dump or restore into; null for "all" (MongoDB) or the default (libSQL). */
  database: z.string().max(64).nullable(),
  user: z.string().max(128).nullable(),
  /** Secrets. */
  password: z.string().max(512),
  rootPassword: z.string().max(512).nullable().default(null),
  port: z.number().int().min(1).max(65535),
  destination: runnerDestinationSchema,
  key: objectKey,
  toolsImage: z.string().min(1).max(512).default(BACKUP_TOOLS_IMAGE),
  /**
   * The database's data volume. libSQL with namespaces is backed up as an archive of it, with
   * the database stopped for the copy (R3-51), and an archive of it (0.1.x's libSQL backups and
   * 1.0's namespaced ones) is restored by unpacking it. A Redis snapshot is loaded into it, since
   * Redis reads one only when it starts (spec 66.8).
   */
  dataVolume: volumeName.nullable().default(null),
};

const databaseName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_$-]{0,63}$/);

/** The live Postgres whose roles a dump may name (spec 53.3). The password is a secret. */
const rolesSource = z.object({
  container: containerRef,
  user: z.string().min(1).max(128),
  password: z.string().max(512),
  port: z.number().int().min(1).max(65535),
});

const restoreDatabase = {
  ...databaseTarget,
  database: databaseName.nullable(),
  sourceDatabase: databaseName.nullable().default(null),
};

export const backupCommandSchemas = {
  /** Lists the bucket or container, or writes to and clears up in the folder (spec 17.1 Test). */
  "backup.test": z.object({
    destination: runnerDestinationSchema,
    toolsImage: z.string().min(1).max(512).default(BACKUP_TOOLS_IMAGE),
    timeoutSeconds: z.number().int().min(1).max(60).default(10),
    /**
     * Names the helper must reach at these addresses only (the control plane checked them), so
     * a test from the Nearzero host can't be pointed somewhere else between the check and the
     * connection (R3-49).
     */
    pinnedHosts: z
      .array(
        z.object({
          host: z.string().regex(/^[A-Za-z0-9._-]{1,253}$/),
          address: z.string().regex(/^[0-9A-Fa-f.:]{2,45}$/),
        }),
      )
      .max(16)
      .default([]),
  }),
  /**
   * Reads an SFTP server's own key without signing in (spec 59.4). Answers a
   * {@link HostKeyAnswer}.
   */
  "backup.host-key": z.object({
    host: ruled(253, sftpHostProblem),
    port: z.number().int().min(1).max(65535),
    /** The address to connect to, when the control plane checked it (R3-49). */
    address: z
      .string()
      .regex(/^[0-9A-Fa-f.:]{2,45}$/)
      .nullable()
      .default(null),
    timeoutSeconds: z.number().int().min(1).max(60).default(10),
  }),
  /** The files under one prefix (spec 24 G1: the control plane only asks for a service's own). */
  "backup.files": z.object({
    destination: runnerDestinationSchema,
    prefix,
    toolsImage: z.string().min(1).max(512).default(BACKUP_TOOLS_IMAGE),
  }),
  /** Deletes files (keep N). */
  "backup.prune": z.object({
    destination: runnerDestinationSchema,
    keys: z.array(objectKey).min(1).max(1000),
    toolsImage: z.string().min(1).max(512).default(BACKUP_TOOLS_IMAGE),
  }),
  /**
   * Dumps a database and streams it, compressed, straight to its destination (streams its log; R3-50:
   * no copy of the dump on the server's disk). `archive`: back up the data volume instead (libSQL
   * with namespaces).
   */
  "backup.database": z.object({ ...databaseTarget, archive: z.boolean().default(false) }),
  /**
   * Streams a backup from its destination into the database (streams its log): checked whole first,
   * then loaded into `database`. The file's format is read from its content: a plain SQL dump, a
   * Postgres archive (pg_restore), a MongoDB archive, a Redis snapshot, or an archive of a libSQL
   * data folder.
   * `sourceDatabase` is the database the file was dumped from, when known (MongoDB renames it).
   */
  "restore.database": z.object(restoreDatabase),
  /**
   * The same into a database made for it (spec 53.4), which keeps its own users: MongoDB's `admin`
   * database is left out, and the roles a Postgres dump names are made first (53.3).
   */
  "restore.new-database": z.object({
    ...restoreDatabase,
    rolesFrom: rolesSource.nullable().default(null),
  }),
  /**
   * Tests that a backup can be restored (spec 53.2; streams): starts a second database of the
   * same image on a network and a volume of its own, loads the backup into it, counts its tables
   * (or collections), and removes all of it. Answers a {@link RestoreTestAnswer}.
   */
  "restore.test-database": z.object({
    ...restoreDatabase,
    /** The live database's container, whose image is used; null when it isn't on the server. */
    container: containerRef.nullable(),
    /** The image to use without it. */
    image: z.string().min(1).max(512),
    env: z.record(z.string().max(128), z.string().max(4_096)),
    mountPath: z.string().regex(/^\/[A-Za-z0-9/_.-]{1,200}$/),
    /** Run in the container until it succeeds; null: ask libSQL over HTTP. */
    ready: z
      .object({
        command: z.array(z.string().max(4_096)).min(1).max(32),
        env: z.record(z.string().max(128), z.string().max(4_096)),
      })
      .nullable(),
    memoryBytes: z
      .number()
      .int()
      .min(64 * 1024 * 1024),
    rolesFrom: rolesSource.nullable().default(null),
  }),
  /** Reads a volume's archive from its destination to its end and lists it, unpacking nothing. */
  "restore.test-volume": z.object({
    runId,
    destination: runnerDestinationSchema,
    key: objectKey,
    toolsImage: z.string().min(1).max(512).default(BACKUP_TOOLS_IMAGE),
  }),
  /** Archives a volume (optionally with the service stopped) and uploads it (streams). */
  "backup.volume": z.object({
    runId,
    volume: volumeName,
    /** This service's containers to stop while copying; started again afterwards. */
    stop: z.array(containerRef).max(64).default([]),
    destination: runnerDestinationSchema,
    key: objectKey,
    toolsImage: z.string().min(1).max(512).default(BACKUP_TOOLS_IMAGE),
  }),
  /**
   * Restores a volume in place (streams): stops the containers that use it, empties it, unpacks
   * the archive and starts them again, even after a failure. Refused when a container outside
   * `allowedContainers` uses the volume.
   */
  "restore.volume": z.object({
    runId,
    volume: volumeName,
    allowedContainers: z.array(containerRef).max(256).default([]),
    destination: runnerDestinationSchema,
    key: objectKey,
    toolsImage: z.string().min(1).max(512).default(BACKUP_TOOLS_IMAGE),
    /**
     * A volume the service mounts that isn't on the server yet is created with these labels
     * (R3-52); without it a missing volume is refused.
     */
    create: z
      .object({ labels: z.record(z.string().max(128), z.string().max(256)) })
      .nullable()
      .default(null),
  }),
  /**
   * What volumes a service's containers mount, which volumes carry its labels, and who uses the
   * named volumes (spec 17.3: never chosen by name prefix).
   */
  "backup.volumes": z.object({
    /** Each set of label filters finds containers (filters in one set must all match). */
    containerLabels: z.array(labelFilter).max(8).default([]),
    volumeLabels: z.array(labelFilter).max(8).default([]),
    /** Named volumes to report on: whether they exist, and every container using them. */
    volumes: z.array(volumeName).max(64).default([]),
  }),
} as const;

export type BackupCommandKind = keyof typeof backupCommandSchemas;

export const BACKUP_STREAMING_COMMANDS = [
  "backup.database",
  "restore.database",
  "backup.volume",
  "restore.volume",
  "restore.new-database",
  "restore.test-database",
  "restore.test-volume",
] as const;

/**
 * How a restore test ended (spec 53.2). "failed" is the backup's fault and nothing else's; a test
 * that couldn't be made says why.
 */
export type RestoreTestAnswer =
  | {
      result: "passed";
      /** The file's size, and what it unpacks to. */
      bytes: number;
      unpackedBytes: number;
      /** Tables, collections or files; null when they can't be counted. */
      items: number | null;
    }
  | { result: "failed" | "not-tested"; reason: string };

/** An SFTP server's own key, as `backup.host-key` answers: its type and the key in base64. */
export interface HostKeyAnswer {
  type: string;
  key: string;
}

/** A file at the destination, as `backup.files` answers. */
export interface BackupFileEntry {
  key: string;
  size: number;
  modifiedAt: string;
}

/** A container as `backup.volumes` answers. */
export interface VolumeUserContainer {
  id: string;
  name: string;
  state: string;
  labels: Record<string, string>;
  mounts: { name: string; destination: string }[];
}

export interface BackupVolumesAnswer {
  containers: VolumeUserContainer[];
  volumes: { name: string; labels: Record<string, string> }[];
  users: Record<string, VolumeUserContainer[]>;
  missing: string[];
}
