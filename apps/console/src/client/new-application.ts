import { NEW_APP_HOSTNAME_NO_SERVER, suggestAppNameBase } from "@nearzero/shared/browser";
import {
  isPublicGitUrl,
  mayBeConnectedRepository,
  portProblem,
  privateMatch,
  privateRepositoryNote,
  type RepositoryMatch,
  repositoryName,
} from "../lib/new-application.ts";
import { asApiError, callApi } from "./api.ts";
import { loadRepositoryDetails, setBuildPaths } from "./git-repository.ts";
import { initNewAppVariables } from "./new-app-variables.ts";

/**
 * The new-application page (spec 06 6.1): "Create without Git" swaps in the image form (sent by
 * client/create-service.ts); otherwise the Provider → Repository → Configure steps, with the
 * public repository URL check and the app name that follows the display name. The variables are
 * client/new-app-variables.ts.
 */

type Step = "provider" | "repository" | "configure";

interface DomainPreview {
  hostname: string | null;
  source: "platform" | "server" | "zone" | "none";
  message: string;
  record: { type: string; name: string; value: string | null; proxy: string } | null;
  zoneOption: { zoneId: string; zoneName: string; hostname: string } | null;
}

let domainTimer: number | undefined;
let domainTicket = 0;

/**
 * The Configure step's Domain (spec 6.1): the hostname the first deploy gives the app on the
 * chosen server (GET /environments/:id/hostname-preview), the server's wildcard record when it
 * needs one, and "Also assign a hostname from the workspace's DNS zone" when a zone exists that
 * the automatic hostname doesn't come from. The zone name chosen is kept on the form for create.
 * With no server to choose, no hostname is previewed (spec 32.21): never the Nearzero host's.
 */
export async function refreshDomainPreview(page: HTMLElement): Promise<void> {
  const configure = page.querySelector<HTMLFormElement>("[data-app-configure]");
  const text = configure?.querySelector<HTMLElement>("[data-app-hostname-preview]");
  if (!configure || !text) return;
  const server = configure.querySelector<HTMLSelectElement>('select[name="serverId"]')?.value ?? "";
  const name = configure.querySelector<HTMLInputElement>('input[name="name"]')?.value.trim() ?? "";
  const ticket = ++domainTicket;
  const record = configure.querySelector<HTMLElement>("[data-app-hostname-record]");
  const option = configure.querySelector<HTMLElement>("[data-app-zone-option]");
  const zoneName = configure.querySelector<HTMLElement>("[data-app-zone-hostname]");
  if (!server) {
    text.textContent = NEW_APP_HOSTNAME_NO_SERVER;
    if (record) record.hidden = true;
    if (option) option.hidden = true;
    delete configure.dataset.zoneHostname;
    return;
  }
  try {
    const answer = await callApi<DomainPreview>(
      "GET",
      `/environments/${encodeURIComponent(page.dataset.environmentId ?? "")}/hostname-preview?serverId=${encodeURIComponent(server)}&name=${encodeURIComponent(name)}`,
    );
    if (ticket !== domainTicket) return;
    text.textContent = answer.message;
    if (record) {
      record.hidden = !answer.record;
      record.textContent = answer.record
        ? `Hostnames like it need this DNS record once, at your DNS provider: ${answer.record.name} ${answer.record.type} ${answer.record.value ?? "the server's public IPv4"} (${answer.record.proxy}).`
        : "";
    }
    if (option) option.hidden = !answer.zoneOption;
    if (zoneName) zoneName.textContent = answer.zoneOption?.hostname ?? "";
    if (answer.zoneOption) configure.dataset.zoneHostname = answer.zoneOption.hostname;
    else delete configure.dataset.zoneHostname;
  } catch (error) {
    if (ticket !== domainTicket) return;
    text.textContent = asApiError(error).message;
    if (option) option.hidden = true;
    delete configure.dataset.zoneHostname;
  }
}

function refreshDomainSoon(page: HTMLElement): void {
  window.clearTimeout(domainTimer);
  domainTimer = window.setTimeout(() => void refreshDomainPreview(page), 400);
}

/** The answer when the host can't say which branch is the default (spec 6.1: then "main"). */
const BRANCH_UNRESOLVED = "Could not resolve repository branch.";
export const BRANCH_FALLBACK_NOTE =
  "The default branch couldn't be looked up, so the branch is main. Change it if the repository uses another.";

/**
 * A connected provider this person may use that sees the repository at a pasted address (POST
 * /git-providers/lookup), or null; a failed question is no answer.
 */
async function connectedRepository(address: string): Promise<RepositoryMatch | null> {
  try {
    const answer = await callApi<{ match: RepositoryMatch | null }>(
      "POST",
      "/git-providers/lookup",
      { url: address },
    );
    return answer.match;
  } catch {
    return null;
  }
}

/**
 * The Configure step fetches through the provider instead of the address (spec 32.27a), as when
 * the repository is picked from the list: its branches and app folders are loaded.
 */
function fetchThroughProvider(
  page: HTMLElement,
  configure: HTMLFormElement,
  match: RepositoryMatch,
): void {
  configure.dataset.gitSource = "provider";
  configure.dataset.providerId = match.provider.id;
  configure.dataset.repository = match.repository.fullName;
  setBuildPaths(configure, []);
  void loadRepositoryDetails(page, configure, match.provider.id, match.repository.fullName);
}

/**
 * Continue on "Public repository URL": the host is asked for the repository's default branch
 * (POST /git/default-branch; SSH addresses start at main), which fills the Branch field. When it
 * can't be looked up (a missing repository, a host without smart HTTP, a timeout) the branch is
 * "main", stays editable, and a note says so (spec 6.1; B3-29). Only an address that isn't a
 * repository URL at all keeps the person on this step. An HTTPS address that can't be read
 * without signing in is offered to the connected providers this person may use: when one sees
 * the repository and says it's private, the app fetches it through that provider, and the note
 * says so (spec 32.27a, 32.29d).
 */
async function continuePublic(page: HTMLElement, form: HTMLFormElement): Promise<void> {
  const input = form.querySelector<HTMLInputElement>('input[name="repositoryUrl"]');
  if (!input) return;
  if (!isPublicGitUrl(input.value)) {
    fieldError(input, input.dataset.message ?? "");
    input.focus();
    return;
  }
  fieldError(input, null);
  const configure = page.querySelector<HTMLFormElement>("[data-app-configure]");
  if (!configure) return;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  form.setAttribute("data-busy", "");
  submit?.setAttribute("aria-disabled", "true");
  const address = input.value.trim();
  let branch: string;
  let fellBack = false;
  let match: RepositoryMatch | null = null;
  try {
    branch = (
      await callApi<{ branch: string; lookedUp: boolean }>("POST", "/git/default-branch", {
        url: address,
      })
    ).branch;
  } catch (error) {
    const problem = asApiError(error);
    // The address itself is wrong: say so here. Anything else: carry on with "main".
    if (problem.code === "invalid_request" && problem.message !== BRANCH_UNRESOLVED) {
      fieldError(input, problem.message);
      input.focus();
      return;
    }
    branch = "main";
    fellBack = true;
    // Maybe it can't be read without signing in: a connected provider that sees it and says
    // it's private fetches it (spec 32.27a). Any other failure (a timeout, a host that can't
    // be reached) keeps the address, with main (32.29d).
    if (mayBeConnectedRepository(address)) match = privateMatch(await connectedRepository(address));
  } finally {
    form.removeAttribute("data-busy");
    submit?.removeAttribute("aria-disabled");
  }
  const note = configure.querySelector<HTMLElement>("[data-branch-note]");
  if (note) {
    note.textContent = match ? privateRepositoryNote(match) : fellBack ? BRANCH_FALLBACK_NOTE : "";
    note.hidden = !match && !fellBack;
  }
  const repository = configure.querySelector<HTMLInputElement>('input[name="repository"]');
  if (repository) repository.value = match ? match.repository.fullName : address;
  const branchInput = configure.querySelector<HTMLInputElement>('input[name="branch"]');
  if (branchInput) branchInput.value = match ? (match.repository.defaultBranch ?? "main") : branch;
  const display = configure.querySelector<HTMLInputElement>('input[name="name"]');
  if (display && !display.value) display.value = repositoryName(address);
  syncAppName(configure, page.dataset.projectName ?? "");
  if (match) fetchThroughProvider(page, configure, match);
  showStep(page, "configure");
  void refreshDomainPreview(page);
  display?.focus();
}

function root(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>("[data-new-app]") ?? null;
}

function showStep(page: HTMLElement, step: Step): void {
  for (const panel of page.querySelectorAll<HTMLElement>("[data-step]")) {
    panel.hidden = panel.dataset.step !== step;
  }
  for (const mark of page.querySelectorAll<HTMLElement>("[data-step-mark]")) {
    if (mark.dataset.stepMark === step) mark.setAttribute("aria-current", "step");
    else mark.removeAttribute("aria-current");
  }
}

function fieldError(input: HTMLInputElement, message: string | null): void {
  const slot = input.closest("[data-field]")?.querySelector<HTMLElement>("[data-field-error]");
  if (message) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
  if (slot) {
    slot.textContent = message ?? "";
    slot.hidden = !message;
  }
}

function syncAppName(form: HTMLElement, projectName: string): void {
  const appName = form.querySelector<HTMLInputElement>("[data-app-name]");
  if (!appName || appName.dataset.edited === "true") return;
  const name = form.querySelector<HTMLInputElement>('input[name="name"]')?.value ?? "";
  appName.value = name.trim() ? suggestAppNameBase(projectName, name) : "";
}

export function initNewApplication(): void {
  initNewAppVariables();
  document.addEventListener("change", (event) => {
    const target = event.target as HTMLInputElement | null;
    const page = root(target);
    if (page && target?.matches('[data-app-configure] select[name="serverId"]')) {
      void refreshDomainPreview(page);
      return;
    }
    if (!page || !target?.matches("[data-app-without-git]")) return;
    const git = page.querySelector<HTMLElement>("[data-app-git]");
    const image = page.querySelector<HTMLElement>("[data-app-image]");
    if (git) git.hidden = target.checked;
    if (image) image.hidden = !target.checked;
    if (target.checked) image?.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const page = root(form);
    if (!page) return;
    if (form.matches("[data-app-public-url]")) {
      event.preventDefault();
      if (!form.hasAttribute("data-busy")) void continuePublic(page, form);
    }
  });

  document.addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement | null;
    const page = root(target);
    if (!page || !target) return;
    const configure = target.closest<HTMLFormElement>("[data-app-configure]");
    if (!configure) return;
    if (target.matches("[data-app-name]")) target.dataset.edited = "true";
    if (target.name === "name") {
      syncAppName(configure, page.dataset.projectName ?? "");
      refreshDomainSoon(page);
    }
    if (target.matches("[data-port]"))
      fieldError(target, target.value ? portProblem(target.value) : null);
  });

  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const page = root(target);
    if (!page) return;
    const go = target?.closest<HTMLElement>("[data-step-go]");
    if (go) {
      showStep(page, go.dataset.stepGo as Step);
      return;
    }
  });
}
