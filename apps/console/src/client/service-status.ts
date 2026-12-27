import type { ServiceLive, ServiceStatus } from "@nearzero/shared/browser";
import { serviceStatus } from "../lib/projects.ts";
import { refreshPage } from "./api.ts";
import { whenNoDialog } from "./dialogs.ts";
import { dropPrefetched } from "./prefetch.ts";

/**
 * The status of the services a page shows, kept current while it is open (spec 5.2): one that
 * goes down says Down within seconds, on its card, in the list and on its own page, with no
 * reload. Everything that shows one carries `data-service-status` and the service's id; its Start
 * button for when it is down carries `data-when-down`.
 *
 * The page asks every 15 seconds while it is in view, more often while something is on its way,
 * and shortly after it was drawn or anything changed from it. A deploy or a Stop from somewhere
 * else changes more than the status (the deploy beside it, the buttons), so the page then draws
 * itself again, once, keeping what is typed on it.
 */

const EVERY_MS = 15_000;
const MOVING_MS = 5_000;
/** The runner reports within a second or so of a container starting or stopping. */
const SOON_MS = 1_500;
/** A look that got no answer by then is given up, and the next one is planned. */
const LATE_MS = 10_000;
/** How many services one question names: more don't fit in an address. */
const AT_ONCE = 200;

interface StatusNow {
  id: string;
  status: ServiceStatus;
  live: ServiceLive | null;
}

let timer: number | undefined;
let due = 0;
/** Moves on with every page, change and look, so an answer from before it is never painted. */
let turn = 0;
/** What this page was drawn again for, "id status": once each, whatever comes of it. */
const drawnFor = new Set<string>();
let drawnPage = "";

function shown(): string[] {
  const ids = new Set<string>();
  for (const element of document.querySelectorAll<HTMLElement>(
    "[data-service-status], [data-when-down]",
  )) {
    const id = element.dataset.serviceStatus ?? element.dataset.whenDown;
    if (id) ids.add(id);
  }
  return [...ids];
}

function paint(service: StatusNow): boolean {
  const { pill, label } = serviceStatus(service);
  const id = CSS.escape(service.id);
  let changed = false;
  for (const element of document.querySelectorAll<HTMLElement>(`[data-service-status="${id}"]`)) {
    if (element.dataset.status === pill && element.textContent?.trim() === label) continue;
    element.textContent = label;
    element.dataset.status = pill;
    changed = true;
  }
  const down = service.status === "running" && service.live === "down";
  for (const element of document.querySelectorAll<HTMLElement>(`[data-when-down="${id}"]`)) {
    const focused = element === document.activeElement;
    element.hidden = !down;
    // The keyboard goes on from the action beside it.
    if (focused && !down) {
      element.parentElement
        ?.querySelector<HTMLElement>("a[href]:not([hidden]), button:not([hidden], [disabled])")
        ?.focus({ preventScroll: true });
    }
  }
  if (changed) document.dispatchEvent(new CustomEvent("nz:service-status", { detail: service.id }));
  return changed;
}

/** Whether the page shows a service as it was before a deploy or a Stop made somewhere else. */
function outdated(services: readonly StatusNow[]): boolean {
  const old = services.filter((service) => {
    const drawn = document.querySelector<HTMLElement>(
      `[data-service-status="${CSS.escape(service.id)}"][data-service-was]`,
    );
    return (
      drawn !== null &&
      drawn.dataset.serviceWas !== service.status &&
      !drawnFor.has(`${service.id} ${service.status}`)
    );
  });
  // Not under an open menu or a list being picked from: the next look tries again.
  if (
    old.length === 0 ||
    document.querySelector("[data-menu]:popover-open, [data-select-bar]:not([hidden])")
  ) {
    return false;
  }
  for (const service of old) drawnFor.add(`${service.id} ${service.status}`);
  return true;
}

function plan(ms: number): void {
  const at = Date.now() + ms;
  if (timer !== undefined && due <= at) return;
  window.clearTimeout(timer);
  due = at;
  timer = window.setTimeout(() => {
    timer = undefined;
    void look();
  }, ms);
}

/** What the services do now, "refused" when this person may not know any more, null for no answer. */
async function read(ids: readonly string[]): Promise<StatusNow[] | "refused" | null> {
  const parts: string[][] = [];
  for (let at = 0; at < ids.length; at += AT_ONCE) parts.push(ids.slice(at, at + AT_ONCE));
  const answers = await Promise.all(
    parts.map(async (part) => {
      // Not callApi: that is for what a person does, and tells the page that something changed.
      const response = await fetch(`/api/v1/services/status?ids=${part.join(",")}`, {
        headers: { accept: "application/json" },
        credentials: "same-origin",
        signal: AbortSignal.timeout(LATE_MS),
      });
      if (response.status === 401 || response.status === 403) return "refused" as const;
      if (!response.ok) return null;
      return ((await response.json()) as { services: StatusNow[] }).services;
    }),
  );
  if (answers.includes("refused")) return "refused";
  const known = answers.flatMap((answer) => (Array.isArray(answer) ? answer : []));
  return answers.every((answer) => answer === null) ? null : known;
}

async function look(): Promise<void> {
  const ids = shown();
  // A tab nobody looks at asks nothing; it asks as soon as it is looked at.
  if (ids.length === 0 || document.visibilityState !== "visible") return;
  turn += 1;
  const asked = turn;
  let moving = false;
  try {
    const services = await read(ids);
    if (services === "refused") return;
    if (services) {
      if (asked === turn) {
        // Pages fetched before this would show the old status (spec 21.7).
        if (services.map(paint).some(Boolean)) dropPrefetched();
        if (outdated(services)) whenNoDialog(() => void refreshPage({ keepTyped: true }));
      }
      moving = services.some(
        (service) =>
          service.status === "deploying" ||
          service.live === "starting" ||
          service.live === "restarting",
      );
    }
  } catch {
    // Nearzero is out of reach, for its own update say: the next look tries again.
  }
  plan(moving ? MOVING_MS : EVERY_MS);
}

export function initServiceStatus(): void {
  document.addEventListener("nz:changed", () => {
    turn += 1;
    if (shown().length > 0) plan(SOON_MS);
  });
  // The next page is in place, but not announced yet: an answer for the last one is too late.
  document.addEventListener("astro:after-swap", () => {
    turn += 1;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && shown().length > 0) plan(0);
  });
}

/** A page was drawn, with its services' status as it was then: maybe a while ago, if prefetched. */
export function watchServicesOnPage(): void {
  turn += 1;
  if (drawnPage !== location.pathname) {
    drawnPage = location.pathname;
    drawnFor.clear();
  }
  if (shown().length > 0) plan(SOON_MS);
}
