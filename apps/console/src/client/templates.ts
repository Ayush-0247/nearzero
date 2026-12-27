import { navigate } from "astro:transitions/client";
import { TEMPLATE_NEEDS_DOMAIN, type TemplateCategory } from "@nearzero/shared/browser";
import type { CreatedService } from "../lib/data/types.ts";
import { templateShown } from "../lib/templates.ts";
import { asApiError, callApi, clearErrors, formBody, setBusy, showErrors } from "./api.ts";
import { tellCreated } from "./create-service.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * Add new → Template (spec 56.5): the picker's search and categories, then the form for the one
 * chosen. A domain is asked for only when the chosen server gives no automatic hostname.
 */

const PICKER = "nz-templates";
const FORM = "nz-template-create";

const dialogOf = (id: string) => document.getElementById(id) as HTMLDialogElement | null;

function filter(root: HTMLElement): void {
  const query = root.querySelector<HTMLInputElement>("[data-template-search]")?.value ?? "";
  const category = (root.querySelector<HTMLSelectElement>("[data-template-category]")?.value ??
    "") as TemplateCategory | "";
  let shown = 0;
  for (const item of root.querySelectorAll<HTMLElement>("[data-template-item]")) {
    const words = item.dataset.words ?? "";
    item.hidden = !templateShown({ words, category: item.dataset.category ?? "" }, query, category);
    if (!item.hidden) shown++;
  }
  const none = root.querySelector<HTMLElement>("[data-template-none]");
  if (none) none.hidden = shown > 0;
}

let ticket = 0;

/** Shows the Domain field when the chosen server gives no automatic hostname. */
async function askForDomain(form: HTMLFormElement): Promise<void> {
  const input = form.querySelector<HTMLInputElement>('input[name="hostname"]');
  const field = input?.closest<HTMLElement>("[data-field]");
  const server = form.querySelector<HTMLSelectElement>('select[name="serverId"]')?.value;
  if (!field || !input) return;
  const current = ++ticket;
  if (!server) {
    field.hidden = true;
    return;
  }
  const answer = await callApi<{ source: string }>(
    "GET",
    `/environments/${encodeURIComponent(form.dataset.environmentId ?? "")}/hostname-preview?serverId=${encodeURIComponent(server)}`,
  ).catch(() => null);
  // Another server or template was chosen meanwhile. Without an answer the API says it on Deploy.
  if (current !== ticket) return;
  // What was typed stays for a server that asks again; a hidden field isn't sent.
  field.hidden = answer?.source !== "none";
}

function choose(tile: HTMLElement): void {
  const dialog = dialogOf(FORM);
  const form = dialog?.querySelector<HTMLFormElement>("[data-template-form]");
  if (!dialog || !form) return;
  const name = tile.dataset.name ?? "";
  const title = dialog.querySelector<HTMLElement>(".nz-dialog-title");
  if (title) title.textContent = name;
  const tip = dialog.querySelector<HTMLElement>(".nz-dialog-head [data-infotip-bubble]");
  if (tip) tip.textContent = tile.dataset.tip ?? "";
  dialog
    .querySelector(".nz-dialog-head [data-infotip-button]")
    ?.setAttribute("aria-label", `About ${name}`);
  form.dataset.firstVisit = tile.dataset.firstVisit ?? "";
  const id = form.querySelector<HTMLInputElement>('input[name="templateId"]');
  if (id) id.value = tile.dataset.template ?? "";
  const field = form.querySelector<HTMLInputElement>('input[name="name"]');
  if (field) field.value = name;
  form.toggleAttribute("data-needs-address", tile.dataset.needsAddress !== undefined);
  const domain = form.querySelector<HTMLInputElement>('input[name="hostname"]');
  if (domain) {
    domain.value = "";
    const wrapper = domain.closest<HTMLElement>("[data-field]");
    if (wrapper) wrapper.hidden = true;
  }
  dialogOf(PICKER)?.close();
  openDialog(dialog);
  void askForDomain(form);
}

function fieldError(form: HTMLFormElement, name: string, message: string): void {
  const input = form.querySelector<HTMLInputElement>(`[name="${name}"]`);
  const slot = input?.closest("[data-field]")?.querySelector<HTMLElement>("[data-field-error]");
  if (!input || !slot) return;
  input.setAttribute("aria-invalid", "true");
  slot.textContent = message;
  slot.hidden = false;
}

function complete(form: HTMLFormElement): boolean {
  clearErrors(form);
  const name = form.querySelector<HTMLInputElement>('input[name="name"]');
  if (!name?.value.trim()) fieldError(form, "name", "Enter a name for the service.");
  const domain = form.querySelector<HTMLInputElement>('input[name="hostname"]');
  if (
    domain &&
    !domain.closest("[hidden]") &&
    !domain.value.trim() &&
    form.hasAttribute("data-needs-address")
  )
    fieldError(form, "hostname", TEMPLATE_NEEDS_DOMAIN);
  const wrong = form.querySelector<HTMLElement>('[aria-invalid="true"]');
  wrong?.focus();
  return !wrong;
}

type FromTemplate = CreatedService & { deployment: { id: string } | null };

async function create(form: HTMLFormElement): Promise<void> {
  setBusy(form, true);
  try {
    const created = await callApi<FromTemplate>(
      "POST",
      `/environments/${encodeURIComponent(form.dataset.environmentId ?? "")}/templates`,
      formBody(form),
    );
    form.closest("dialog")?.close();
    tellCreated(created);
    // What to do on the first visit stays until it is closed; the service's ⓘ keeps it after that.
    const visit = form.dataset.firstVisit;
    if (visit) showToast(visit, { tone: "info", persist: true });
    await navigate(`${form.dataset.serviceBase ?? ""}${encodeURIComponent(created.service.id)}`);
  } catch (error) {
    const problem = asApiError(error);
    // A server that lost its automatic hostname since the form opened: the field shows now.
    if (problem.fields.hostname) {
      const domain = form.querySelector<HTMLInputElement>('input[name="hostname"]');
      const wrapper = domain?.closest<HTMLElement>("[data-field]");
      if (wrapper) wrapper.hidden = false;
    }
    showErrors(form, problem);
  } finally {
    setBusy(form, false);
  }
}

export function initTemplates(): void {
  document.addEventListener("input", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target?.matches?.("[data-template-search], [data-template-category]")) return;
    const root = target.closest<HTMLElement>("[data-templates]");
    if (root) filter(root);
  });
  document.addEventListener("change", (event) => {
    const target = event.target as HTMLElement | null;
    if (!target?.matches?.('select[name="serverId"]')) return;
    const form = target.closest<HTMLFormElement>("[data-template-form]");
    if (form) void askForDomain(form);
  });
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const tile = target?.closest<HTMLElement>("[data-template]");
    if (tile) {
      choose(tile);
      return;
    }
    if (!target?.closest("[data-template-back]")) return;
    target.closest("dialog")?.close();
    const picker = dialogOf(PICKER);
    if (picker) openDialog(picker);
  });
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.dataset.templateForm === undefined) return;
    event.preventDefault();
    if (!form.hasAttribute("data-busy") && complete(form)) void create(form);
  });
  // The guide's address opens the picker once; going back or reloading doesn't open it again.
  document.addEventListener("astro:page-load", () => {
    const url = new URL(location.href);
    if (url.searchParams.get("add") !== "template") return;
    url.searchParams.delete("add");
    history.replaceState(history.state, "", url);
  });
}
