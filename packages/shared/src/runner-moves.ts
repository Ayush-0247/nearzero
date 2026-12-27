import { z } from "zod";

/**
 * Runner commands that copy a service's data to another server (spec 55.3). The sending runner
 * reads a volume, or a Compose stack's own folder, as a tar archive, compresses it and hands it
 * to the control plane in parts; the receiving runner takes the parts in order, checks the whole
 * and only then unpacks it. The two servers never talk to each other. They are new command kinds,
 * so an older runner answers them with "unsupported".
 */

/**
 * One part of a copy: small enough for a proxy in front of Nearzero to let through. Nearzero's
 * own router gives a request a minute to arrive, so this also has to fit through a slow line.
 */
export const MOVE_PART_BYTES = 4 * 1024 * 1024;

/** The move a volume or a holder container was made by; never carried to the next copy. */
export const MOVE_LABEL = "dev.nearzero.move";
/** The one copy that made it, so a copy given up on never removes what a newer one made. */
export const MOVE_TRANSFER_LABEL = "dev.nearzero.move-transfer";
/** The service a copied volume came with, so no other service's copy ever takes its place. */
export const MOVE_SERVICE_LABEL = "dev.nearzero.move-service";

const volumeName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/);
/** A Compose project: the service's app name, which also names its folder on the server. */
const stackProject = z
  .string()
  .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/)
  .max(63);

export const movePlaceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("volume"), name: volumeName }),
  z.object({ type: z.literal("stack"), project: stackProject }),
]);
export type MovePlace = z.infer<typeof movePlaceSchema>;

export const moveCommandSchemas = {
  /** What is on the server of these volumes and stack folders, their sizes, and the free space. */
  "data.measure": z.object({
    volumes: z.array(volumeName).max(256).default([]),
    stacks: z.array(stackProject).max(64).default([]),
  }),
  /** Sends one volume or stack folder to the control plane, which hands it to the receiver. */
  "data.send": z.object({ transferId: z.string().uuid(), place: movePlaceSchema }),
  /** Takes what the sender sent, checks it, and unpacks it into a new volume or folder. */
  "data.receive": z.object({
    transferId: z.string().uuid(),
    moveId: z.string().uuid(),
    /** Whose it is: only an earlier try of this service's own copy is ever replaced. */
    serviceId: z.string().uuid(),
    place: movePlaceSchema,
    /** A volume's labels on the old server, so Compose finds its own volume again. */
    labels: z.record(z.string().max(256), z.string().max(4096)).default({}),
  }),
  /** Removes what a move that didn't finish left here: only what carries its id. */
  "data.forget": z.object({
    moveId: z.string().uuid(),
    stacks: z.array(stackProject).max(64).default([]),
  }),
} as const;

export type MoveCommandKind = keyof typeof moveCommandSchemas;

export interface MeasuredVolume {
  name: string;
  exists: boolean;
  /** Null when the server couldn't tell. */
  bytes: number | null;
  /** Kept on other storage by its driver or the driver's options, so it isn't copied. */
  elsewhere: boolean;
  labels: Record<string, string>;
  /** The move that made it, when one did. */
  moveId: string | null;
}

export interface MeasuredStack {
  project: string;
  exists: boolean;
  bytes: number | null;
  moveId: string | null;
}

/** What `data.measure` answers. */
export interface DataMeasure {
  volumes: MeasuredVolume[];
  stacks: MeasuredStack[];
  /** Free bytes where a copy is kept and unpacked, whichever is less; null when unknown. */
  freeBytes: number | null;
}

/** What `data.send` and `data.receive` answer. */
export interface DataCopied {
  /** Compressed, as it went over the wire. */
  sentBytes: number;
  sha256: string;
}

/** The end of a copy, which the receiver gets instead of a part. */
export const moveEndSchema = z.object({
  parts: z.number().int().min(0),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type MoveEnd = z.infer<typeof moveEndSchema>;
