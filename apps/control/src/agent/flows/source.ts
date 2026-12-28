import type { AgentFormAnswer } from "@nearzero/shared";
import {
  type ImportIntent,
  type ImportState,
  newImportState,
  resumeImport,
  startImport,
} from "./git-import.ts";
import { checkLink, type LinkIntent, type LinkState, resumeLink, startLink } from "./git-link.ts";
import type { FlowModule, FlowResult, FlowRun, FlowState } from "./kit.ts";
import { repositoryLink } from "./parse.ts";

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
  }
  return resumeImport(run, raw, answer);
}

export const gitImportFlow: FlowModule<ImportIntent> = {
  start: (run, intent) => startImport(run, newImportState(intent)),
  resume: resumeSource,
};

export const gitLinkFlow: FlowModule<LinkIntent> = { start: startLink, resume: resumeSource };
