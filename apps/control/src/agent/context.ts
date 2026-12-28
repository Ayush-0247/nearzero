import {
  AGENT_POLICIES,
  type AgentPolicy,
  type AgentPolicySwitches,
  type FormRequest,
  type PickerPurpose,
  type StepRecords,
} from "@nearzero/shared";
import type { WorkspaceActor } from "../http/actor.ts";
import type { ControlServices } from "../services.ts";
import type { TurnEvents } from "./events.ts";
import type { ModelInputs, ModelProvider } from "./provider/provider.ts";
import type { AgentSettings } from "./settings.ts";

/**
 * What a capability gets while it runs: the person's actor (their own permissions), the
 * workspace's Agent policies, the turn it belongs to and its stop signal.
 */

export interface AgentContext {
  services: ControlServices;
  settings: AgentSettings;
  actor: WorkspaceActor;
  policies: AgentPolicySwitches;
  session: { id: string; authorId: string };
  turn: { id: string; deepResearch: boolean };
  /** Fires when the person presses Stop: waits end, running actions keep going. */
  signal: AbortSignal;
  provider: ModelProvider;
  modelKey: string;
  /** The chat model and the small one, as the provider of the key that runs them names them. */
  model: string;
  smallModel: string;
  modelInputs: ModelInputs;
  researchKey: string | null;
  events: TurnEvents;
  /** Whether the chat has files (the file capabilities exist only then). */
  hasFiles: boolean;
  /** SSH keys added through this chat's form: usable without "Read SSH keys". */
  sessionKeys: Set<string>;
  /** Deploys requested in this request, by service (the deploy cap, spec 19.6). */
  deploys: Record<string, number>;
  /** Replaces the live status line while a long step runs ("Following web"), without a time: the
   *  page has its own. */
  status(label: string): void;
  /** A row of its own inside a capability (each service of a project delete). */
  subStep(label: string, target: string): SubStep;
}

export interface SubStep {
  finish(
    state: "succeeded" | "failed",
    label: string,
    reason?: string | null,
    result?: string | null,
    /** The final target, when it is only known at the end ("3 found"). */
    target?: string,
  ): Promise<void>;
}

/** Turns into a "Needs permission" row and the permission card (spec 19.9). */
export class PolicyRefusal extends Error {
  constructor(
    readonly policy: AgentPolicy,
    message?: string,
  ) {
    super(
      message ??
        (policy === "production"
          ? `This changes a production environment, which needs the "${AGENT_POLICIES.production.label}" Agent policy.`
          : `This needs the "${AGENT_POLICIES[policy].label}" Agent policy, which is off in this workspace.`),
    );
    this.name = "PolicyRefusal";
  }
}

/** What an action still has to be told, asked in the picker the guided steps use. */
export interface ChoiceQuestion {
  /** The field of the action's input the choice goes into. */
  field: string;
  /** What is chosen, in words ("server"). */
  what: string;
  purpose: Extract<PickerPurpose, "project" | "service" | "server" | "branch">;
  title: string;
}

export interface ChoiceOption {
  value: string;
  label: string;
  description?: string;
}

/**
 * An action can't go on before the person chooses something (30d R4-08, 62.1): they pick it in a
 * form, and the action runs again with their choice. Never a failed row, never a list in words.
 */
export class ChoiceNeeded extends Error {
  constructor(
    readonly question: ChoiceQuestion,
    readonly options: ChoiceOption[],
  ) {
    super(`The person is choosing the ${question.what} in a form.`);
    this.name = "ChoiceNeeded";
  }
}

const SERVER_QUESTION: ChoiceQuestion = {
  field: "server",
  what: "server",
  purpose: "server",
  title: "Which server should it run on?",
};

/** No server was named and at least one of theirs is ready. */
export function serverChoice(options: ChoiceOption[]): ChoiceNeeded {
  return new ChoiceNeeded(SERVER_QUESTION, options);
}

/** Kept with the turn while the person chooses. */
export interface PendingChoice {
  question: ChoiceQuestion;
  input: Record<string, unknown>;
  offered: string[];
}

/** The choice a waiting action asked for, if that is what it waits on. */
export function pendingChoice(context: Record<string, unknown>): PendingChoice | null {
  // A picker shown by 1.4.13 or older only ever asked for the server.
  const before = context.serverChoice as Omit<PendingChoice, "question"> | undefined;
  const choice = (before ? { ...before, question: SERVER_QUESTION } : context.choice) as
    | PendingChoice
    | undefined;
  return typeof choice === "object" &&
    choice !== null &&
    typeof choice.question?.field === "string" &&
    typeof choice.input === "object" &&
    Array.isArray(choice.offered)
    ? choice
    : null;
}

/** A refusal of the model's input itself (a secret-looking command, file contents…). */
export class InputRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputRefusal";
  }
}

export function requirePolicy(ctx: AgentContext, policy: AgentPolicy): void {
  if (!ctx.policies[policy]) throw new PolicyRefusal(policy);
}

/** Anything that would change an environment named "production" (spec 19.9, 20 intro). */
export function requireProductionAllowed(ctx: AgentContext, environmentName: string): void {
  if (environmentName === "production" && !ctx.policies.production) {
    throw new PolicyRefusal("production");
  }
}

/**
 * What the Agent passes when it creates a service (B1-56): while production changes are off, the
 * copy every other environment gets is left out of production, and the result says so.
 */
export function agentCreateOptions(ctx: AgentContext): {
  skipCopy: (environment: { name: string }) => string | null;
} {
  return {
    skipCopy: (environment) =>
      environment.name === "production" && !ctx.policies.production
        ? `Not copied: "${AGENT_POLICIES.production.label}" is off for the Agent. Add it there from the console, or turn the policy on.`
        : null,
  };
}

export interface FormAsk {
  form: FormRequest;
  /** The status line while it waits ("Waiting for the SSH key"). */
  waitLabel: string;
  /** Kept with the turn until the answer comes (never a value the person typed). */
  context: Record<string, unknown>;
}

export interface AccessRef {
  kind: "project" | "environment" | "service" | "server";
  id: string;
  projectId?: string;
  environmentId?: string;
}

export interface CapabilityOutcome {
  /** The row's short target: names only ("web on prod-1", "3 found"). */
  target: string;
  /** What the model reads (secrets are removed again before it goes anywhere). */
  result: unknown;
  /** The row's raw result, when it should differ from `result`. */
  display?: string;
  /** What it found, as a table in the chat (spec 66.3). */
  records?: StepRecords;
  /** What the step touched, so viewers of a shared session see only what they may (G6). */
  refs?: AccessRef[];
  /** Marks the row failed with this reason; the model still gets `result`. */
  failed?: string | null;
  /** What it was asked about isn't there: a quiet row, not a failed one (62.1). */
  notFound?: string;
  form?: FormAsk;
  /** A deploy was requested for this service (the deploy cap, spec 19.6). */
  deployedServiceId?: string;
  /** Files to show the model again (images, PDFs without text), when it takes them. */
  showFiles?: string[];
  /** After a form answer: Nearzero's own reply, which ends the turn without asking the model. */
  reply?: string;
}
