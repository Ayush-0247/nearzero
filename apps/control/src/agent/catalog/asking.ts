import { GIT_PROVIDER_KINDS, GIT_PROVIDER_LABELS, type GitProviderKind } from "@nearzero/shared";
import { z } from "zod";
import { defineCapability } from "../capability.ts";
import { type ImportBuilder, type Intent, repositoryLink } from "../flows/parse.ts";

/**
 * The two ways the model involves the person (62.1): a question with its answers as buttons, and
 * Nearzero's own guided deploy. Both look the same at every point of a chat, so the model never
 * lists choices in words.
 */

export const askPersonCapability = defineCapability({
  name: "ask_person",
  area: "asking",
  description:
    "Ask the person one question and show 2 to 8 short answers as buttons. Use it every time you need them to choose or confirm something that no other action asks for by itself; never write a question with its choices as text. They can also answer in their own words. Not for secrets (request_variables) and not for deploying from Git (deploy_repository asks everything itself).",
  input: z.object({
    question: z.string().trim().min(1).max(300).describe("One question, in plain words."),
    options: z
      .array(
        z.object({
          label: z.string().trim().min(1).max(80),
          description: z.string().trim().max(160).optional(),
        }),
      )
      .min(2)
      .max(8),
  }),
  policies: [],
  changes: false,
  quiet: true,
  label: { running: "Asking you", done: "Asked you" },
  async run(_ctx, input) {
    const labels = [...new Set(input.options.map((option) => option.label))];
    return {
      target: "",
      result: { waiting: "The person sees the question with its answers as buttons." },
      form: {
        form: {
          kind: "picker",
          purpose: "choice",
          title: input.question,
          options: labels.map((label) => {
            const description = input.options.find((option) => option.label === label)?.description;
            return { value: label, label, ...(description ? { description } : {}) };
          }),
          searchable: false,
        },
        waitLabel: "Waiting for your answer",
        context: { question: input.question, offered: labels },
      },
    };
  },
  async answer(_ctx, context, answer) {
    const offered = Array.isArray(context.offered) ? (context.offered as string[]) : [];
    if (answer.outcome === "typed" && answer.text) {
      return { target: "", result: { inTheirOwnWords: answer.text } };
    }
    const chosen =
      answer.outcome === "chosen" && answer.option && offered.includes(answer.option)
        ? answer.option
        : null;
    return {
      target: "",
      result: chosen ? { answer: chosen } : { answer: null, note: "They chose nothing." },
    };
  },
});

const BUILDERS = [
  "automatic",
  "dockerfile",
  "compose",
  "static",
  "railpack",
  "nixpacks",
  "heroku",
  "paketo",
] as const satisfies readonly ImportBuilder[];

/** "GitHub", "gitlab": a kind of account, not the name of one. */
function kindNamed(account: string | undefined): GitProviderKind | null {
  const wanted = account?.trim().toLowerCase();
  if (!wanted) return null;
  for (const [kind, label] of Object.entries(GIT_PROVIDER_LABELS)) {
    if (kind === wanted || label.toLowerCase() === wanted) return kind as GitProviderKind;
  }
  return null;
}

const optionalName = (what: string) => z.string().trim().max(300).optional().describe(what);

export const deployRepositoryCapability = defineCapability({
  name: "deploy_repository",
  area: "applications",
  description:
    "Deploy a Git repository with Nearzero's own steps. The person picks the Git account, repository, branch, project, server and how it runs from buttons, fills in its variables in the secure form, and the deploy is followed to the end. Someone without a Git account is offered to connect one or to paste the link of a public repository. Use it whenever the person wants to deploy, import or add something from Git, the second and tenth time in a chat just like the first. Call it at once: don't list accounts, repositories, projects or servers first, and don't ask about them. Pass only what the person said or chose, and leave out the rest: the steps ask for it. To deploy a service that already exists again, use deploy_service.",
  input: z.object({
    repository: optionalName("owner/name, its short name, or the repository's link."),
    account: optionalName(
      "The Git account's name, or its kind (GitHub, GitLab…), if they said it.",
    ),
    project: optionalName("The project it goes in, or the name of a new one."),
    server: optionalName("The server, if they said it."),
    branch: optionalName("The branch, if they said it."),
    name: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional()
      .describe("The new service's name, if they gave one."),
    folder: optionalName("The app's folder inside the repository, if they said it."),
    builder: z.enum(BUILDERS).optional().describe("How to build it, if they said it."),
    deploy: z
      .boolean()
      .optional()
      .describe("False only when they asked to import it without deploying."),
  }),
  policies: ["services.configure", "services.import-git"],
  changes: false,
  label: { running: "Starting a deploy", done: "Started a deploy" },
  startTarget: (input) => input.repository ?? "",
  guided(input): Intent {
    const link = input.repository ? repositoryLink(input.repository) : null;
    const details = {
      name: input.name ?? null,
      builder: input.builder ?? null,
      // "." and "/" are the repository's root, which is where it looks anyway.
      folder: input.folder?.replace(/^(?:\.?\/+)+|\/+$/g, "").replace(/^\.$/, "") || null,
    };
    const place = {
      project: input.project || null,
      server: input.server || null,
      deploy: input.deploy !== false,
    };
    if (link) {
      return {
        flow: "git_link",
        link: { ...link, branch: input.branch || link.branch },
        ...place,
        ...details,
      };
    }
    const kind = kindNamed(input.account);
    return {
      flow: "git_import",
      repository: input.repository || null,
      provider: kind,
      account: kind ? null : input.account || null,
      branch: input.branch || null,
      ...place,
      ...details,
    };
  },
  async run() {
    // The guided steps take it before it gets here; without them there is nothing to run.
    return { target: "", result: { note: "The guided steps couldn't start." } };
  },
});

export const connectGitAccountCapability = defineCapability({
  name: "connect_git_account",
  area: "git",
  description:
    "Show the buttons that connect a Git account (GitHub, GitLab, Bitbucket or Gitea) right in the chat. The chat notices when it is connected and goes on by itself with choosing a repository to deploy. Use it whenever the person wants to connect a Git account; never send them to the settings for it.",
  input: z.object({
    kind: z.enum(GIT_PROVIDER_KINDS).optional().describe("Which one, if they said it."),
  }),
  policies: ["services.configure", "services.import-git"],
  changes: false,
  label: { running: "Connecting a Git account", done: "Asked for a Git account" },
  guided(input): Intent {
    return {
      flow: "git_import",
      repository: null,
      provider: input.kind ?? null,
      connect: true,
      project: null,
      server: null,
      branch: null,
      deploy: true,
      name: null,
      builder: null,
      folder: null,
    };
  },
  async run() {
    return { target: "", result: { note: "The guided steps couldn't start." } };
  },
});

export const askingCapabilities = [
  askPersonCapability,
  deployRepositoryCapability,
  connectGitAccountCapability,
];
