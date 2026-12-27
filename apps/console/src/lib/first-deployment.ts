import type { FirstDeploymentGuide, ServerTarget } from "./data/types.ts";
import { offersHost, serverChoices } from "./projects.ts";
import { newApplicationPath, projectPath } from "./routes.ts";
import { OPEN_TEMPLATES } from "./templates.ts";

/**
 * The card that leads to a first deployment (spec 57.1). Its steps come from what is there:
 * a finished one has its tick, the first open one says what to press, the later ones are named.
 */

export type GuideStepKey = "server" | "choose" | "live";

export interface GuideStep {
  key: GuideStepKey;
  label: string;
  /** "running": a deployment is on its way. */
  state: "done" | "open" | "running" | "later";
  detail: string | null;
  /** The button of the first open step; the second step has three of its own. */
  action: "add-server" | "finish-server" | "choose" | "follow" | "open-service" | null;
  /** The server step also offers Nearzero's own server (spec 58.1). */
  offersHost?: boolean;
}

export const FIRST_PROJECT_NAME = "My first project";

export function guideSteps(
  guide: FirstDeploymentGuide,
  targets: readonly ServerTarget[],
  isInstanceAdmin = false,
): GuideStep[] {
  const ready = serverChoices(targets).length > 0;
  const started = targets.some((target) => !target.host && target.readiness !== "ready");
  const { service } = guide;
  const server: GuideStep = {
    key: "server",
    label: "Add a server",
    state: ready ? "done" : "open",
    detail:
      ready || guide.can.addServer
        ? null
        : "Ask an owner or admin of this workspace to give you one.",
    action: ready || !guide.can.addServer ? null : started ? "finish-server" : "add-server",
    offersHost: !ready && offersHost(targets, isInstanceAdmin),
  };
  const choose: GuideStep = {
    key: "choose",
    label: "Choose what to deploy",
    state: service ? "done" : ready ? "open" : "later",
    detail: null,
    action: service || !ready ? null : "choose",
  };
  const live: GuideStep = {
    key: "live",
    label: "Watch it go live",
    state: !service ? "later" : service.deploying ? "running" : ready ? "open" : "later",
    detail: !service
      ? null
      : service.deploying
        ? `${service.name} is being deployed.`
        : `${service.name} isn't live yet.`,
    // With no server ready, the first step is the one to do.
    action: !service ? null : service.deploying ? "follow" : ready ? "open-service" : null,
  };
  return [server, choose, live];
}

/** What the second step's buttons lead to. */
export const GUIDE_CHOICES = [
  { key: "git", label: "From Git" },
  { key: "template", label: "Template" },
  { key: "image", label: "Docker image" },
] as const;

export type GuideChoice = (typeof GUIDE_CHOICES)[number]["key"];

export function isGuideChoice(value: string): value is GuideChoice {
  return GUIDE_CHOICES.some((choice) => choice.key === value);
}

/** The page a choice opens, in the project to deploy into. */
export function guideChoicePath(
  workspace: string,
  place: { projectId: string; environmentId: string },
  choice: GuideChoice,
): string {
  const { projectId, environmentId } = place;
  if (choice === "template")
    return `${projectPath(workspace, projectId, environmentId)}?${OPEN_TEMPLATES}`;
  const page = newApplicationPath(workspace, projectId, environmentId);
  return choice === "image" ? `${page}?source=image` : page;
}
