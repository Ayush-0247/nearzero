import { asApiError, callApi, refreshPage } from "./api.ts";
import { focusOnOpen } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Letting apps run on Nearzero's own server (spec 58.1): "Use this server" where someone finds
 * out they have none, and the choice under Settings -> About Nearzero.
 */

const turn = (on: boolean) => callApi<{ message: string }>("PUT", "/host/deploys", { on });

/** Puts the server picker in every form that had none, keeping what was typed in them. */
function showPickers(): boolean {
  const empty = document.querySelectorAll<HTMLElement>("[data-no-server]");
  for (const field of empty) {
    const picker = field.querySelector<HTMLTemplateElement>("[data-host-picker]");
    const form = field.closest("form");
    if (!picker || !form) continue;
    field.replaceWith(picker.content.cloneNode(true));
    form.dataset.hasServers = "true";
    for (const button of form.querySelectorAll<HTMLButtonElement>('button[type="submit"]')) {
      button.disabled = false;
    }
    // The form looks at what is chosen again: the address this server gives, and whether a
    // Compose file from a repository can be sent.
    const chosen = form.querySelectorAll('[name="serverId"], [name="source"]:checked');
    for (const input of chosen) input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return empty.length > 0;
}

async function turnOn(button: HTMLElement): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  try {
    const { message } = await turn(true);
    button.closest("dialog")?.close();
    if (showPickers()) {
      const pickers = document.querySelectorAll<HTMLElement>('select[name="serverId"]');
      focusOnOpen([...pickers].find((picker) => picker.checkVisibility()));
    } else await refreshPage();
    showToast(message, { tone: "success" });
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error", persist: true });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

async function follow(input: HTMLInputElement, choice: HTMLFieldSetElement): Promise<void> {
  const on = input.value === "on";
  choice.disabled = true;
  try {
    const { message } = await turn(on);
    // The workspace it was turned on from may use it now: the rows below say so.
    await refreshPage();
    showToast(message, { tone: "success" });
  } catch (error) {
    // As it was: the other of the two.
    for (const other of choice.querySelectorAll("input")) other.checked = other !== input;
    showToast(asApiError(error).message, { tone: "error", persist: true });
  } finally {
    choice.disabled = false;
  }
}

export function initHostDeploys(): void {
  document.addEventListener("click", (event) => {
    const button = (event.target as Element | null)?.closest<HTMLElement>("[data-host-deploys-on]");
    if (button) void turnOn(button);
  });
  document.addEventListener("change", (event) => {
    const input = event.target as Element | null;
    const choice = input?.closest<HTMLFieldSetElement>("[data-host-deploys]");
    if (choice && input instanceof HTMLInputElement) void follow(input, choice);
  });
}
