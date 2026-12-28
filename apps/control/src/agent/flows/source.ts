import type { AgentFormAnswer } from "@nearzero/shared";
import {
  advance,
  type ImportIntent,
  type ImportState,
  linkStep,
  newImportState,
  resumeImport,
  startImport,
} from "./git-import.ts";
import {
  accountsOnHost,
  addressWords,
  checkLink,
  type LinkIntent,
  type LinkState,
  resumeLink,
  startLink,
} from "./git-link.ts";
import type { FlowModule, FlowResult, FlowRun, FlowState } from "./kit.ts";
import { type RepositoryAddress, repositoryAddress, repositoryLink } from "./parse.ts";

/**
 * Where the code comes from (62.2): a connected Git account or a public repository's link. The
 * person may give a link at any step that asks for an account or a repository, so an import that
 * started one way can go on the other.
 */

const SOURCE_STEPS: ReadonlySet<ImportState["asking"]> = new Set([
  "connect",
  "provider",
  "link",
  "repository",
]);

/** An address on a host one of the person's accounts is on is that account's repository (63.6). */
async function useOwnHost(
  run: FlowRun,
  state: ImportState,
  address: RepositoryAddress,
): Promise<boolean> {
  if (address.kind !== "path") return false;
  for (const kind of ["gitlab", "gitea"] as const) {
    const account = (await accountsOnHost(run.ctx, address.host, kind))[0];
    if (!account) continue;
    state.provider = { id: account.id, name: account.name, kind: account.kind };
    state.want.provider = account.kind;
    state.want.connect = false;
    state.want.repository = address.fullName;
    return true;
  }
  return false;
}

/** Starts an import; the model may pass an address no step here can read. */
async function startSource(run: FlowRun, intent: ImportIntent): Promise<FlowResult> {
  const state = newImportState(intent);
  const address = repositoryAddress(intent.repository ?? "");
  if (!address || (await useOwnHost(run, state, address))) return startImport(run, state);
  state.want.repository = null;
  if (run.hasModel && address.kind !== "credentials") {
    return {
      kind: "handover",
      summary: "The address needs another action.",
      note: "deploy_repository can't read that address: it takes links of GitHub, GitLab, Bitbucket and Codeberg, and repositories of connected accounts. Don't call it with this address again. create_app_from_git_url takes any https address, and an SSH one with a saved key: use it for this one.",
    };
  }
  run.say(addressWords(address));
  return startImport(run, state);
}

/** Goes on with any deploy from Git, wherever it waited. */
export async function resumeSource(
  run: FlowRun,
  raw: FlowState,
  answer: AgentFormAnswer,
): Promise<FlowResult> {
  if (raw.stage === "link") return resumeLink(run, raw as LinkState, answer);
  if (raw.stage === "import" && answer.outcome === "typed") {
    const { asking, want } = raw as ImportState;
    const link = SOURCE_STEPS.has(asking) ? repositoryLink(answer.text ?? "") : null;
    if (link) {
      return checkLink(run, {
        link: { ...link, branch: link.branch ?? want.branch },
        project: want.project,
        server: want.server,
        deploy: want.deploy,
        name: want.name ?? null,
        builder: want.builder ?? null,
        folder: want.folder ?? null,
      });
    }
    const address = SOURCE_STEPS.has(asking) ? repositoryAddress(answer.text ?? "") : null;
    if (address) {
      const state = raw as ImportState;
      if (await useOwnHost(run, state, address)) return advance(run, state);
      run.say(addressWords(address));
      return asking === "repository" ? advance(run, state) : linkStep(run, state);
    }
  }
  return resumeImport(run, raw, answer);
}

export const gitImportFlow: FlowModule<ImportIntent> = {
  start: startSource,
  resume: resumeSource,
};

export const gitLinkFlow: FlowModule<LinkIntent> = { start: startLink, resume: resumeSource };
