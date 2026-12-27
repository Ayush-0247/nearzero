import { z } from "zod";
import type { ServiceKind } from "./project-rules.ts";

/** Moving a project to another workspace (spec 55): the requests, the plan and what follows it. */

export const MOVING_REFUSAL =
  "This project is being moved to another workspace, so nothing in it can change until that is done.";

/** What a push or a deploy webhook is answered while its project moves (spec 55.5). */
export const PUSH_WHILE_MOVING =
  "This project is being moved to another workspace. This is deployed once that is done.";

/** For setup, a restart or a delete of a server a move works on. It names no project. */
export function serverMovingMessage(server: string): string {
  return `A project is being moved from or to ${server}. Wait until that is done.`;
}

const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const moveWaySchema = z.enum(["bring", "copy"]);
export type MoveWay = z.infer<typeof moveWaySchema>;

export const moveChoicesSchema = z.object({
  workspaceId: id,
  /** By the id of the server the services leave ("host" is Nearzero's own). */
  servers: z
    .record(z.string().max(64), z.object({ way: moveWaySchema, serverId: id.nullish() }))
    .default({}),
  /** A destination of the new workspace for the backup schedules; null drops them. */
  destinationId: id.nullish(),
  deleteOld: z.boolean().default(false),
});
export type MoveChoices = z.output<typeof moveChoicesSchema>;

export const startMoveRequestSchema = moveChoicesSchema.extend({
  fingerprint: z.string().min(8).max(128),
  confirm: z.string().max(200),
});
export type StartMoveRequest = z.output<typeof startMoveRequestSchema>;

/** A workspace the person can move a project to, and what is there. */
export interface MoveTargetView {
  id: string;
  name: string;
  slug: string;
  /** What its sign-in rules still ask of the person first, or null. */
  refusal: string | null;
}

export interface MovePlanServer {
  id: string;
  name: string;
  isHost: boolean;
  services: number;
  way: MoveWay | null;
  /** Null when the server can come along, else why it can't. */
  bringRefusal: string | null;
  /** The server of the new workspace the data goes to. */
  to: { id: string; name: string } | null;
}

export interface MovePlanItem {
  serviceId: string;
  name: string;
  kind: ServiceKind;
  environmentName: string;
  way: MoveWay | null;
  /** Of its data that is copied; null when the server couldn't tell or nothing is copied. */
  bytes: number | null;
  /** Down while it is copied and deployed. */
  down: boolean;
}

export interface MovePlan {
  project: { id: string; name: string };
  to: MoveTargetView;
  servers: MovePlanServer[];
  /** The new workspace's servers a copy can go to. */
  targets: { id: string; name: string }[];
  destinations: { id: string; name: string }[];
  destinationId: string | null;
  /** How many backup schedules the project has. */
  schedules: number;
  items: MovePlanItem[];
  copyBytes: number | null;
  /** Whether any running service is stopped for the move. */
  downtime: boolean;
  /** The domains to point at another address after a copy. */
  dns: { host: string; address: string | null }[];
  /** What is different afterwards, in words. */
  changes: string[];
  /** Data that stays behind, and why. */
  notCopied: { service: string; what: string; reason: string }[];
  blockers: string[];
  canMove: boolean;
  fingerprint: string;
}

export const MOVE_PHASES = [
  "waiting",
  "checking",
  "stopping",
  "copying",
  "switching",
  "deploying",
  "cleaning",
  "undoing",
  "finished",
] as const;
export type MovePhase = (typeof MOVE_PHASES)[number];
export type MoveState = "running" | "done" | "failed" | "cancelled";
export type MoveItemState =
  | "waiting"
  | "stopping"
  | "copying"
  | "copied"
  | "deploying"
  | "done"
  | "failed";

export interface ProjectMoveView {
  id: string;
  state: MoveState;
  phase: MovePhase;
  project: { id: string; name: string };
  from: { name: string; slug: string | null };
  /** Its slug only for someone who can open it. */
  to: { name: string; slug: string | null };
  /** What it waits for right now, in words; null while it works. */
  waitingFor: string | null;
  /** The project has changed workspace, whatever became of its services. */
  switched: boolean;
  /** Cancel is still possible. */
  canCancel: boolean;
  cancelling: boolean;
  items: {
    serviceId: string;
    name: string;
    kind: ServiceKind;
    environmentName: string;
    copies: boolean;
    state: MoveItemState;
    totalBytes: number | null;
    copiedBytes: number;
    error: string | null;
  }[];
  message: string;
  error: string | null;
  notes: string[];
  createdAt: string;
  finishedAt: string | null;
}
