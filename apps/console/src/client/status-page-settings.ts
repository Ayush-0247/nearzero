import { STATUS_PAGE_TEXT } from "@nearzero/shared/browser";
import type { StatusPageView } from "../lib/data/operations-types.ts";
import { statusSettingsChecking, statusSettingsSeen } from "../lib/status-settings.ts";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { showToast } from "./toasts.ts";

/**
 * The status page's settings (spec 47.3, 60.6): the services on it save at once. A service's menu
 * moves it, names it and takes it off, and Add services sends the ticked ones, with a search over
 * the list. Each change sends the whole ordered list (PUT /status-page/services) with the services
 * it was made from, so a page opened before someone else's change can't undo it. Changes made
 * quickly wait for each other, and the page's data reloads in place once the last one is saved,
 * keeping what is typed elsewhere on it.
 *
 * The services' status stays current while the page is open: asked for every few seconds while one
 * waits for its first answer, then twice a minute. While the page's own domain waits for DNS or
 * its certificate, the page asks again every 15 seconds.
 */

const WATCH_MS = 15_000;
const STATES_MS = 30_000;
/** While a service waits for its first answer. */
const CHECKING_MS = 4_000;

interface Entry {
  serviceId: string;
  label: string | null;
}

function root(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-status-settings]");
}

/** The services on the page, in their order, with each one's saved label. */
function entries(): Entry[] {
  return Array.from(root()?.querySelectorAll<HTMLElement>("[data-sp-service]") ?? []).map(
    (row) => ({
      serviceId: row.dataset.spService ?? "",
      label: row.dataset.spLabel ? row.dataset.spLabel : null,
    }),
  );
}

const REDRAW_MS = 30_000;

/** Changes run one after the other, each on the list the one before it saved. */
let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;
/** The list as last saved, until the page shows it. */
let latest: Entry[] | null = null;
/** The page shows an older list than the one saved. */
let stale = false;

/**
 * Saves the list with one change made to it: `edit` gets the list as it is when its turn comes,
 * and gives null when there's nothing to change any more. Resolves true once saved.
 */
function change(
  edit: (list: Entry[]) => Entry[] | null,
  message: string,
  form?: HTMLFormElement,
): Promise<boolean> {
  waiting += 1;
  const button = form?.querySelector<HTMLElement>('button[type="submit"]');
  button?.setAttribute("aria-disabled", "true");
  const run = queue.then(async () => {
    let saved = false;
    try {
      const current = latest ?? entries();
      const next = root() ? edit(current) : null;
      if (next) {
        await callApi("PUT", "/status-page/services", {
          services: next,
          known: current.map((item) => item.serviceId),
        });
        latest = next;
        saved = true;
        stale = true;
        showToast(message, { tone: "success" });
      }
    } catch (error) {
      const problem = asApiError(error);
      showToast(problem.message, { tone: "error" });
      // Someone else changed the list: show it as it is now.
      if (problem.code === "conflict") {
        latest = null;
        stale = true;
      }
    } finally {
      button?.removeAttribute("aria-disabled");
      if (saved || stale) form?.closest("dialog")?.close();
    }
    waiting -= 1;
    if (waiting === 0 && stale) {
      stale = false;
      // A page that never comes doesn't hold up the next change: it goes on from `latest`.
      const late = new Promise<void>((resolve) => window.setTimeout(resolve, REDRAW_MS));
      if (root()) await Promise.race([refreshPage({ keepTyped: true }), late]);
    }
    return saved;
  });
  queue = run.catch(() => {});
  return run;
}

function rowOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>("[data-sp-service]") : null;
}

async function move(button: HTMLElement, direction: "up" | "down"): Promise<void> {
  const row = rowOf(button);
  if (!row) return;
  const id = row.dataset.spService ?? "";
  button.closest<HTMLElement>("[data-menu]")?.hidePopover();
  const saved = await change((current) => {
    const list = [...current];
    const at = list.findIndex((item) => item.serviceId === id);
    const to = direction === "up" ? at - 1 : at + 1;
    const [item] = at < 0 || to < 0 || to >= list.length ? [] : list.splice(at, 1);
    if (!item) return null;
    list.splice(to, 0, item);
    return list;
  }, STATUS_PAGE_TEXT.servicesSaved);
  if (saved && waiting === 0) focusMenu(id);
}

/** Keeps the keyboard on a service's menu button after the page redrew itself. */
function focusMenu(serviceId: string | undefined): void {
  if (!serviceId) return;
  document
    .querySelector<HTMLElement>(
      `[data-sp-service="${CSS.escape(serviceId)}"] .nz-sp-row-actions > button`,
    )
    ?.focus({ preventScroll: true });
}

function serviceIdOf(form: HTMLFormElement): string {
  return form.querySelector<HTMLInputElement>('[name="serviceId"]')?.value ?? "";
}

/** The dialog closes first, so what is behind it redraws itself; a refusal is told in a toast. */
async function remove(form: HTMLFormElement): Promise<void> {
  const id = serviceIdOf(form);
  const row = root()?.querySelector<HTMLElement>(`[data-sp-service="${CSS.escape(id)}"]`);
  const next = row?.nextElementSibling ?? row?.previousElementSibling;
  const neighbour = next instanceof HTMLElement ? next.dataset.spService : undefined;
  const saved = await change(
    (list) =>
      list.some((item) => item.serviceId === id)
        ? list.filter((item) => item.serviceId !== id)
        : null,
    STATUS_PAGE_TEXT.servicesSaved,
    form,
  );
  // Its button is gone: the keyboard goes on from the service beside it, or from Add services.
  if (!saved || waiting > 0) return;
  if (neighbour) focusMenu(neighbour);
  else root()?.querySelector<HTMLElement>('[data-dialog-open="nz-sp-add"]')?.focus();
}

async function saveLabel(form: HTMLFormElement): Promise<void> {
  const id = serviceIdOf(form);
  const label = (form.querySelector<HTMLInputElement>('[name="label"]')?.value ?? "")
    .trim()
    .replace(/\s+/g, " ");
  const now = (latest ?? entries()).find((item) => item.serviceId === id);
  if (!now || (now.label ?? "") === label) {
    form.closest("dialog")?.close();
    return;
  }
  await change(
    (list) =>
      list.map((item) => (item.serviceId === id ? { ...item, label: label || null } : item)),
    STATUS_PAGE_TEXT.labelSaved,
    form,
  );
}

// ---- Add services

function filterOptions(form: HTMLFormElement): void {
  const query =
    form.querySelector<HTMLInputElement>("[data-sp-search]")?.value.trim().toLowerCase() ?? "";
  let any = false;
  for (const group of form.querySelectorAll<HTMLElement>("[data-sp-group]")) {
    let shown = 0;
    for (const option of group.querySelectorAll<HTMLElement>("[data-sp-option]")) {
      const match = !query || (option.dataset.spOption ?? "").includes(query);
      option.hidden = !match;
      if (match) shown += 1;
    }
    group.hidden = shown === 0;
    if (shown > 0) any = true;
  }
  const none = form.querySelector<HTMLElement>("[data-sp-none]");
  if (none) none.hidden = any;
}

function updateAddButton(form: HTMLFormElement): void {
  const count = form.querySelectorAll<HTMLInputElement>("[data-sp-pick]:checked").length;
  const submit = form.querySelector<HTMLButtonElement>("[data-sp-add-submit]");
  if (!submit) return;
  submit.disabled = count === 0;
  submit.textContent = count > 1 ? `Add ${count} services` : "Add";
}

async function addServices(form: HTMLFormElement): Promise<void> {
  const picked = Array.from(form.querySelectorAll<HTMLInputElement>("[data-sp-pick]:checked")).map(
    (input) => ({ serviceId: input.value, label: null }),
  );
  if (picked.length === 0) return;
  await change(
    (list) => {
      const fresh = picked.filter(
        (item) => !list.some((other) => other.serviceId === item.serviceId),
      );
      return fresh.length > 0 ? [...list, ...fresh] : null;
    },
    STATUS_PAGE_TEXT.servicesSaved,
    form,
  );
}

// ---- The services' status

let states: number | undefined;

/** Something is open or being saved: the page isn't redrawn under it. */
function occupied(): boolean {
  return waiting > 0 || document.querySelector("dialog[open], [data-menu]:popover-open") !== null;
}

function watchStates(afterMs = STATES_MS): void {
  window.clearTimeout(states);
  if (root()?.dataset.spSeen) states = window.setTimeout(askStates, afterMs);
}

async function askStates(): Promise<void> {
  const shown = root();
  if (!shown?.dataset.spSeen) return;
  let next = STATES_MS;
  if (!document.hidden) {
    try {
      const view = await callApi<StatusPageView>("GET", "/status-page");
      if (!shown.isConnected) return;
      if (statusSettingsChecking(view)) next = CHECKING_MS;
      if (statusSettingsSeen(view) !== shown.dataset.spSeen) {
        if (!occupied()) {
          await refreshPage({ keepTyped: true });
          return;
        }
        next = CHECKING_MS;
      }
    } catch {
      // A blip: ask again next time.
    }
  }
  if (shown.isConnected) watchStates(next);
}

// ---- The page's own domain

let watching: number | undefined;
let asking = false;

function watched(): HTMLElement | null {
  const section = root()?.querySelector<HTMLElement>("[data-sp-domain-watch]");
  return section?.dataset.spDomainWatch ? section : null;
}

function watchDomain(): void {
  window.clearTimeout(watching);
  if (watched()) watching = window.setTimeout(askAgain, WATCH_MS);
}

async function askAgain(): Promise<void> {
  const section = watched();
  if (!section || asking || document.hidden) {
    if (section) watchDomain();
    return;
  }
  const shown = section.dataset.spDomainWatch;
  asking = true;
  try {
    const answer = await callApi<{ domain: { state: string } | null }>(
      "POST",
      "/status-page/domain/check",
    );
    if (!section.isConnected) return;
    if ((answer.domain?.state ?? null) !== shown && !occupied()) {
      await refreshPage({ keepTyped: true });
      return;
    }
  } catch {
    // A blip: ask again next time.
  } finally {
    asking = false;
  }
  if (section.isConnected) watchDomain();
}

async function checkDomain(button: HTMLElement): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.setAttribute("aria-disabled", "true");
  try {
    await callApi("POST", "/status-page/domain/check");
    await refreshPage({ keepTyped: true });
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

export function initStatusPageSettings(): void {
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest("[data-status-settings]")) return;
    const moveButton = target.closest<HTMLElement>("[data-sp-move]");
    if (moveButton) {
      event.preventDefault();
      void move(moveButton, moveButton.dataset.spMove === "down" ? "down" : "up");
      return;
    }
    const check = target.closest<HTMLElement>("[data-sp-domain-check]");
    if (check) {
      event.preventDefault();
      void checkDomain(check);
    }
  });
  document.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const form = target.closest<HTMLFormElement>("[data-sp-add-form]");
    if (!form) return;
    if (target.matches("[data-sp-search]")) filterOptions(form);
    if (target.matches("[data-sp-pick]")) updateAddButton(form);
  });
  document.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.matches("[data-sp-pick]")) return;
    const form = target.closest<HTMLFormElement>("[data-sp-add-form]");
    if (form) updateAddButton(form);
  });
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const save = form.matches("[data-sp-add-form]")
      ? addServices
      : form.matches("[data-sp-label-form]")
        ? saveLabel
        : form.matches("[data-sp-remove-form]")
          ? remove
          : null;
    if (!save) return;
    event.preventDefault();
    void save(form);
  });
  const onPage = () => {
    watchDomain();
    // Soon after it opens when a service waits for its first answer: the first question says so.
    watchStates(root()?.querySelector('[data-status="run"]') ? CHECKING_MS : STATES_MS);
  };
  document.addEventListener("astro:page-load", () => {
    latest = null;
    onPage();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (watched()) void askAgain();
    void askStates();
  });
  if (document.readyState !== "loading") onPage();
  else document.addEventListener("DOMContentLoaded", onPage);
}
