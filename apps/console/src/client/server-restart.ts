import {
  namesInShort,
  SERVER_RESTART_TEXT,
  type SecurityUpdatesView,
  type ServerRestartPlan,
} from "@nearzero/shared/browser";
import { asApiError, callApi, clearErrors, showErrors } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { watchRestart } from "./server-state.ts";

/**
 * Restarting a server (spec 46.7): Restart to finish updates on its card and Restart on its
 * Security tab open one dialog, which names what stops and starts again and asks first. Once it is asked for, the
 * page follows the server (client/server-state.ts): the card and the tab say how it goes, and a
 * toast says how it went.
 */

function restartDialog(): HTMLDialogElement | null {
  return document.querySelector<HTMLDialogElement>("#nz-server-restart");
}

function open(button: HTMLElement): void {
  const dialog = restartDialog();
  const id = button.dataset.serverRestart ?? "";
  const form = dialog?.querySelector<HTMLFormElement>("[data-server-restart-form]");
  if (!dialog || !form || !id) return;
  const field = form.elements.namedItem("serverId") as HTMLInputElement;
  field.value = id;
  const title = dialog.querySelector(".nz-dialog-title");
  if (title) title.textContent = SERVER_RESTART_TEXT.heading(button.dataset.serverName ?? "");
  clearErrors(form);
  showPlan(form, null);
  openDialog(dialog, button);
  void readPlan(form, id);
}

/** How many names show at once. */
const SHOWN = 6;

/** "Shop API, Web and 7 more", where the 7 more show at a press. */
function listNames(value: HTMLElement, names: readonly string[]): void {
  const short = namesInShort(names);
  const more = / and (\d+ more)$/.exec(short);
  const rest = more?.[1] ?? "";
  if (!rest || names.length <= SHOWN) {
    value.textContent = short;
    return;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "nz-text-link";
  button.textContent = rest;
  button.addEventListener("click", () => {
    value.textContent = namesInShort(names, names.length);
    value.tabIndex = -1;
    value.focus({ preventScroll: true });
  });
  value.replaceChildren(short.slice(0, short.length - rest.length), button);
}

/** The services and other containers that run there now, by name. */
function showPlan(form: HTMLFormElement, plan: ServerRestartPlan | null): void {
  const box = form.querySelector<HTMLElement>("[data-restart-plan]");
  if (!box) return;
  const row = (selector: string, names: readonly string[]) => {
    const element = box.querySelector<HTMLElement>(selector);
    const value = element?.querySelector<HTMLElement>("dd");
    if (!element || !value) return;
    element.hidden = names.length === 0;
    listNames(value, names);
  };
  row("[data-restart-services]", plan?.services ?? []);
  row("[data-restart-others]", plan?.others ?? []);
  box.hidden = !plan || plan.services.length + plan.others.length === 0;
}

async function readPlan(form: HTMLFormElement, id: string): Promise<void> {
  try {
    const { plan } = await callApi<{ plan: ServerRestartPlan }>(
      "GET",
      `/servers/${encodeURIComponent(id)}/restart`,
    );
    // Another server's dialog may be open by now.
    const field = form.elements.namedItem("serverId") as HTMLInputElement;
    if (field.value === id) showPlan(form, plan);
  } catch {
    // The dialog says that everything stops and starts again; it only can't name it.
  }
}

async function restart(form: HTMLFormElement): Promise<void> {
  const go = form.querySelector<HTMLButtonElement>("[data-server-restart-go]");
  const id = (form.elements.namedItem("serverId") as HTMLInputElement).value;
  if (!go || go.disabled || !id) return;
  clearErrors(form);
  go.disabled = true;
  go.setAttribute("aria-busy", "true");
  try {
    const answer = await callApi<{ updates: SecurityUpdatesView }>(
      "POST",
      `/servers/${encodeURIComponent(id)}/restart`,
    );
    form.closest("dialog")?.close();
    void watchRestart(id, answer.updates.lastRestart);
  } catch (error) {
    showErrors(form, asApiError(error));
  } finally {
    go.disabled = false;
    go.removeAttribute("aria-busy");
  }
}

export function initServerRestart(): void {
  document.addEventListener("click", (event) => {
    const button = (event.target as Element | null)?.closest?.<HTMLElement>(
      "button[data-server-restart]",
    );
    if (button) open(button);
  });
  document.addEventListener("submit", (event) => {
    const form = event.target as HTMLFormElement | null;
    if (!form?.matches("[data-server-restart-form]")) return;
    event.preventDefault();
    void restart(form);
  });
}
