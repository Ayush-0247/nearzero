import { z } from "zod";
import {
  ACCESS_KEY_MAX,
  azureAccountProblem,
  azureContainerProblem,
  azureKeyProblem,
  BACKUP_MESSAGES,
  bucketProblem,
  cleanSftpFolder,
  cleanSftpHost,
  DESTINATION_NAME_MAX,
  ENDPOINT_MAX,
  endpointProblem,
  hostKeyProblem,
  KEEP_MAX,
  normalizeFolder,
  parseCron,
  REGION_MAX,
  regionProblem,
  S3_PROVIDERS,
  SECRET_KEY_MAX,
  SFTP_FOLDER_MAX,
  SFTP_HOST_MAX,
  SFTP_KEY_MAX,
  SFTP_PASSWORD_MAX,
  SFTP_USER_MAX,
  sftpFolderProblem,
  sftpHostProblem,
  sftpPortProblem,
  sftpUserProblem,
} from "./backup-rules.ts";
import { serviceNameField } from "./projects.ts";

/**
 * Request schemas for backup destinations, schedules, runs and restores (spec 08 8.3, 17). The
 * control plane validates with these; the words and pure rules live in backup-rules.ts,
 * re-exported here.
 */

export * from "./backup-rules.ts";

const uuid = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    "Pick one from the list.",
  );

const nameField = z
  .string()
  .trim()
  .min(1, "Enter a name for this destination.")
  .max(DESTINATION_NAME_MAX, `Use at most ${DESTINATION_NAME_MAX} characters.`);

const endpointField = z
  .string()
  .trim()
  .max(ENDPOINT_MAX, `Use at most ${ENDPOINT_MAX} characters.`)
  .superRefine((value, context) => {
    const problem = endpointProblem(value);
    if (problem) context.addIssue({ code: "custom", message: problem });
  })
  .transform((value) => value.replace(/\/+$/, ""));

const bucketField = z
  .string()
  .trim()
  .superRefine((value, context) => {
    const problem = bucketProblem(value);
    if (problem) context.addIssue({ code: "custom", message: problem });
  });

const regionField = z
  .string()
  .trim()
  .max(REGION_MAX, `Use at most ${REGION_MAX} characters.`)
  .superRefine((value, context) => {
    const problem = regionProblem(value);
    if (problem) context.addIssue({ code: "custom", message: problem });
  })
  .transform((value) => (value === "" ? "auto" : value));

const keyField = (max: number, message: string) =>
  z
    .string()
    .max(max, `Use at most ${max} characters.`)
    .refine((value) => !/[\s]/.test(value.trim()) && !/[\0\r\n]/.test(value), message)
    .transform((value) => value.trim());

const accessKeyField = keyField(ACCESS_KEY_MAX, "Paste the access key ID without spaces.");
const secretKeyField = keyField(SECRET_KEY_MAX, "Paste the secret access key without spaces.");

/** A text field checked by one of backup-rules.ts's rules, after `clean`. */
const ruledField = (
  max: number,
  problem: (value: string) => string | null,
  clean: (value: string) => string = (value) => value.trim(),
) =>
  z
    .string()
    .max(max, `Use at most ${max} characters.`)
    .transform((value, context) => {
      const cleaned = clean(value);
      const wrong = problem(cleaned);
      if (wrong === null) return cleaned;
      context.addIssue({ code: "custom", message: wrong });
      return z.NEVER;
    });

/** A secret that may be left blank, to keep the saved one. */
const blankOr = (max: number, problem: (value: string) => string | null) =>
  ruledField(max, (value) => (value === "" ? null : problem(value)));

const s3Provider = z.enum(S3_PROVIDERS, "Pick a provider.");
const azureProvider = z.literal("azure-blob");
const sftpProvider = z.literal("sftp");

const accountField = ruledField(64, azureAccountProblem);
const containerField = ruledField(64, azureContainerProblem);
const accountKeyField = blankOr(SECRET_KEY_MAX, azureKeyProblem);

const hostField = ruledField(SFTP_HOST_MAX, sftpHostProblem, cleanSftpHost);
const portField = z
  .union([
    z.number(),
    z
      .string()
      .trim()
      .regex(/^\d{1,5}$/, "Enter a port from 1 to 65535."),
  ])
  .transform((value, context) => {
    const port = Number(value);
    const wrong = sftpPortProblem(port);
    if (wrong === null) return port;
    context.addIssue({ code: "custom", message: wrong });
    return z.NEVER;
  });
const userField = ruledField(SFTP_USER_MAX, sftpUserProblem);
const sftpFolderField = ruledField(SFTP_FOLDER_MAX, sftpFolderProblem, cleanSftpFolder);
/** Kept as typed: a password may start or end with a space. */
const passwordField = z
  .string()
  .max(SFTP_PASSWORD_MAX, `Use at most ${SFTP_PASSWORD_MAX} characters.`)
  .refine((value) => !/[\0\r\n]/.test(value), "Enter the password on one line.");
const privateKeyField = z
  .string()
  .max(SFTP_KEY_MAX, "That's larger than any SSH key.")
  .transform((value) => value.trim().replace(/\r\n?/g, "\n"));
/** The server's own key, as the person checked it: "ssh-ed25519 AAAA…". */
const hostKeyField = ruledField(3_000, (value) => (value === "" ? null : hostKeyProblem(value)));

const s3Fields = {
  provider: s3Provider,
  endpoint: endpointField,
  bucket: bucketField,
  region: regionField.default("auto"),
};
const azureFields = { provider: azureProvider, account: accountField, container: containerField };
const sftpFields = {
  provider: sftpProvider,
  host: hostField,
  port: portField.default(22),
  user: userField,
  folder: sftpFolderField,
  hostKey: hostKeyField.default(""),
};
const sftpSecrets = {
  password: passwordField.default(""),
  privateKey: privateKeyField.default(""),
};

/** Where a destination points and what opens it, by kind (spec 17.1, 59). */
export const createDestinationRequestSchema = z.discriminatedUnion(
  "provider",
  [
    z.object({
      name: nameField,
      ...s3Fields,
      accessKeyId: accessKeyField.refine((value) => value !== "", "Paste the access key ID."),
      secretAccessKey: secretKeyField.refine(
        (value) => value !== "",
        "Paste the secret access key.",
      ),
    }),
    z.object({
      name: nameField,
      ...azureFields,
      accountKey: accountKeyField.refine((value) => value !== "", "Paste the account key."),
    }),
    z.object({ name: nameField, ...sftpFields, ...sftpSecrets }),
  ],
  { error: "Pick a provider." },
);

/**
 * Blank secrets keep the saved ones (spec 17.1). Only the fields of the destination's own kind are
 * looked at; its kind never changes (spec 59.2).
 */
export const updateDestinationRequestSchema = z.object({
  name: nameField.optional(),
  provider: z.union([s3Provider, azureProvider, sftpProvider], "Pick a provider.").optional(),
  endpoint: endpointField.optional(),
  bucket: bucketField.optional(),
  region: regionField.optional(),
  accessKeyId: accessKeyField.optional(),
  secretAccessKey: secretKeyField.optional(),
  account: accountField.optional(),
  container: containerField.optional(),
  accountKey: accountKeyField.optional(),
  host: hostField.optional(),
  port: portField.optional(),
  user: userField.optional(),
  folder: sftpFolderField.optional(),
  password: passwordField.optional(),
  privateKey: privateKeyField.optional(),
  hostKey: hostKeyField.optional(),
});

export const testDestinationRequestSchema = z.object({
  /** The server to test from (a server id or "host"); the first reachable one when left out. */
  serverId: z.string().max(64).optional(),
});

const tested = {
  destinationId: z.string().max(64).optional(),
  serverId: z.string().max(64).optional(),
};

/**
 * Test connection from the Add or Edit dialog, before saving (spec 17.1): the typed values. On
 * edit (`destinationId`), blank secrets use the saved ones; a new destination needs them.
 */
export const testDestinationValuesRequestSchema = z.discriminatedUnion(
  "provider",
  [
    z.object({
      ...tested,
      ...s3Fields,
      accessKeyId: accessKeyField.default(""),
      secretAccessKey: secretKeyField.default(""),
    }),
    z.object({ ...tested, ...azureFields, accountKey: accountKeyField.default("") }),
    z.object({ ...tested, ...sftpFields, ...sftpSecrets }),
  ],
  { error: "Pick a provider." },
);

/** Reads an SFTP server's own key, for the person to check before anything is sent to it. */
export const readHostKeyRequestSchema = z.object({
  host: hostField,
  port: portField.default(22),
  serverId: z.string().max(64).optional(),
});

const folderField = z
  .string()
  .max(400)
  .transform((value, context) => {
    const result = normalizeFolder(value);
    if ("folder" in result) return result.folder;
    context.addIssue({ code: "custom", message: result.problem });
    return z.NEVER;
  });

const cronField = z
  .string()
  .max(200)
  .transform((value, context) => {
    const parsed = parseCron(value);
    if (parsed.ok) return parsed.cron.expression;
    context.addIssue({ code: "custom", message: parsed.message });
    return z.NEVER;
  });

const keepField = z.union([z.number(), z.null(), z.literal("")]).transform((value, context) => {
  if (value === null || value === "") return null;
  if (!Number.isInteger(value) || value < 1 || value > KEEP_MAX) {
    context.addIssue({ code: "custom", message: BACKUP_MESSAGES.keepProblem });
    return z.NEVER;
  }
  return value;
});

const databaseField = z
  .string()
  .trim()
  .max(64, "Use at most 64 characters.")
  .refine(
    (value) => value === "" || /^[A-Za-z0-9_][A-Za-z0-9_$-]{0,63}$/.test(value),
    "Enter a database name: letters, numbers, _ and -.",
  );

const volumeField = z
  .string()
  .trim()
  .min(1, "Pick a volume.")
  .max(255)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/, "Pick a volume from the list.");

/** The most destinations one request can add a schedule for. */
export const SCHEDULE_DESTINATIONS_MAX = 10;

export const createScheduleRequestSchema = z
  .object({
    /** One destination, or several: each gets a schedule of its own (spec 59.5). */
    destinationId: uuid.optional(),
    destinationIds: z
      .array(uuid)
      .max(SCHEDULE_DESTINATIONS_MAX, `Pick at most ${SCHEDULE_DESTINATIONS_MAX} destinations.`)
      .optional(),
    /** Databases: which database to dump (spec 08 8.3); blank means the service's own. */
    database: databaseField.optional(),
    /** Volume backups (spec 17.3). */
    volume: volumeField.optional(),
    stopService: z.boolean().default(false),
    folder: folderField,
    cron: cronField,
    keep: keepField.default(null),
    enabled: z.boolean().default(true),
    /** Restore its newest file as a test every week (spec 53.2). */
    testWeekly: z.boolean().default(true),
  })
  .refine((input) => input.destinationId || input.destinationIds?.length, {
    path: ["destinationIds"],
    message: "Pick at least one destination.",
  });

/** Back up now without a schedule (spec 59.5): one file, kept until somebody deletes it. */
export const backUpNowRequestSchema = z.object({
  destinationId: uuid,
  database: databaseField.optional(),
  volume: volumeField.optional(),
  stopService: z.boolean().default(false),
});

export const updateScheduleRequestSchema = z.object({
  destinationId: uuid.optional(),
  database: databaseField.optional(),
  volume: volumeField.optional(),
  stopService: z.boolean().optional(),
  folder: folderField.optional(),
  cron: cronField.optional(),
  keep: keepField.optional(),
  enabled: z.boolean().optional(),
  testWeekly: z.boolean().optional(),
});

export const listFilesQuerySchema = z.object({
  destinationId: uuid,
  /** Blank: straight under the app name, where a folderless schedule moved from 0.1.x wrote. */
  folder: z.union([z.literal(""), folderField]),
  volume: volumeField.optional(),
});

export const restoreRequestSchema = z.object({
  destinationId: uuid,
  key: z.string().min(1, "Pick a backup.").max(1024),
  /** The service's name as typed. Not asked for a restore into a new database. */
  confirm: z.string().max(200).default(""),
  /**
   * Database restores: the name of a new database to add and load the backup into, instead of
   * overwriting this one (spec 53.4).
   */
  newName: serviceNameField.optional(),
  /** Volume restores: the volume to restore into. */
  volume: volumeField.optional(),
  /**
   * Database restores: the database to load the backup into (R3-45). Blank or left out: the
   * database the backup was dumped from.
   */
  database: databaseField.optional(),
});

export type CreateDestinationRequest = z.output<typeof createDestinationRequestSchema>;
export type UpdateDestinationRequest = z.output<typeof updateDestinationRequestSchema>;
export type TestDestinationValuesRequest = z.output<typeof testDestinationValuesRequestSchema>;
export type ReadHostKeyRequest = z.output<typeof readHostKeyRequestSchema>;
export type BackUpNowRequest = z.output<typeof backUpNowRequestSchema>;
export type CreateScheduleRequest = z.output<typeof createScheduleRequestSchema>;
export type UpdateScheduleRequest = z.output<typeof updateScheduleRequestSchema>;
export type RestoreRequest = z.output<typeof restoreRequestSchema>;
