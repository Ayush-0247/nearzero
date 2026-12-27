import type { MoveItemState, MovePlan, MovePlanItem, ProjectMoveView } from "@nearzero/shared";
import { formatBytes } from "@nearzero/shared/browser";
import type { PillStatus } from "../components/ui/StatusPill.astro";

/**
 * Moving a project to another workspace (spec 55): the words of the dialog
 * (components/projects/MoveProjectDialog.astro, client/project-move.ts) for what the plan and the
 * move say. The shapes are the API's (docs/api/projects.md).
 */

const services = (count: number) => `${count} ${count === 1 ? "service" : "services"}`;

/** One sentence under the choices: how much moves and whether anything stops for it. */
export function moveSummary(plan: MovePlan): string {
  if (plan.items.length === 0) return `${plan.project.name} has no services, so it moves at once.`;
  const copied = plan.items.filter((item) => item.way === "copy");
  if (copied.length === 0) {
    return plan.items.length === 1
      ? "Its service moves with its server and keeps running."
      : `Its ${services(plan.items.length)} move with their servers and keep running.`;
  }
  const size = plan.copyBytes ? ` (${formatBytes(plan.copyBytes)})` : "";
  if (!plan.downtime)
    return `Nothing is running, so nothing stops while the data is copied${size}.`;
  const down = plan.items.filter((item) => item.down).length;
  return down === plan.items.length
    ? `Everything stops while its data is copied${size}, then starts in ${plan.to.name}.`
    : `${services(down)} of ${plan.items.length} ${down === 1 ? "stops" : "stop"} while the data is copied${size}, then ${down === 1 ? "starts" : "start"} in ${plan.to.name}.`;
}

/** The choices for one server's services: with it, or copied to one of the new workspace's. */
export function serverOptions(
  plan: MovePlan,
  serverId: string,
): { value: string; label: string; selected: boolean }[] {
  const server = plan.servers.find((item) => item.id === serverId);
  if (!server) return [];
  const some = server.bringRefusal === null || plan.targets.length > 0;
  return [
    // Nothing is chosen while it can't come along: the way out is picked, never assumed.
    ...(server.way === null && some
      ? [{ value: "", label: "Choose a server", selected: true }]
      : []),
    ...(server.bringRefusal === null
      ? [{ value: "bring", label: "The server moves too", selected: server.way === "bring" }]
      : []),
    ...plan.targets.map((target) => ({
      value: `copy:${target.id}`,
      label: `Copy to ${target.name}`,
      selected: server.way === "copy" && server.to?.id === target.id,
    })),
  ];
}

/** What a choice above means in the request. */
export function choiceOf(value: string): { way: "bring" | "copy"; serverId: string | null } | null {
  if (value === "bring") return { way: "bring", serverId: null };
  return value.startsWith("copy:") ? { way: "copy", serverId: value.slice(5) } : null;
}

/** The dim half of a plan's row: where the service is and how much of it is copied. */
export function planItemDetail(item: MovePlanItem): string {
  const size = item.way === "copy" && item.bytes ? ` · ${formatBytes(item.bytes)}` : "";
  return `${item.environmentName}${size}`;
}

const MOVE_ITEM_STATES: Record<MoveItemState, { label: string; pill: PillStatus }> = {
  waiting: { label: "Waiting", pill: "idle" },
  stopping: { label: "Stopping…", pill: "run" },
  copying: { label: "Copying…", pill: "run" },
  copied: { label: "Copied", pill: "run" },
  deploying: { label: "Deploying…", pill: "run" },
  done: { label: "Moved", pill: "ok" },
  failed: { label: "Not running", pill: "fail" },
};

type RunItem = ProjectMoveView["items"][number];

/** A service's state as a pill. One that has stopped waits for its turn to be copied. */
export function moveItemLook(
  move: Pick<ProjectMoveView, "phase">,
  item: Pick<RunItem, "state">,
): { label: string; pill: PillStatus } {
  if (item.state === "stopping" && move.phase !== "stopping") {
    return { label: "Stopped", pill: "idle" };
  }
  return MOVE_ITEM_STATES[item.state];
}

/** The dim half of a move's row: how far its copy is, or what went wrong. */
export function moveItemDetail(item: RunItem): string {
  if (item.error) return `${item.environmentName}: ${item.error}`;
  if (item.state !== "copying" || item.copiedBytes === 0) return item.environmentName;
  const done = formatBytes(item.copiedBytes);
  return item.totalBytes && item.totalBytes >= item.copiedBytes
    ? `${item.environmentName} · ${done} of ${formatBytes(item.totalBytes)}`
    : `${item.environmentName} · ${done}`;
}

export function moveTitle(move: Pick<ProjectMoveView, "state" | "project" | "to">): string {
  const { project, to } = move;
  if (move.state === "running") return `Moving ${project.name} to ${to.name}`;
  return move.state === "done" ? `${project.name} moved` : `${project.name} wasn't moved`;
}

/** The line under the message: what it waits for, or that the dialog can be closed. */
export function moveDetail(move: ProjectMoveView): string | null {
  if (move.error) return move.error;
  if (move.state !== "running") return null;
  if (move.waitingFor) return `Waiting: ${move.waitingFor}`;
  return "You can close this. It keeps going.";
}

/** What a move that ended without its dialog open says: how it went, and what is left to know. */
export function moveEnded(
  move: Pick<ProjectMoveView, "state" | "message" | "error" | "notes" | "project" | "items">,
): { text: string; tone: "success" | "error" } {
  const said = move.message.startsWith(move.project.name)
    ? move.message
    : `${move.project.name}: ${move.message}`;
  return {
    text: [said, move.error, ...move.notes].filter(Boolean).join(" "),
    tone:
      move.state === "done" && !move.items.some((item) => item.state === "failed")
        ? "success"
        : "error",
  };
}
