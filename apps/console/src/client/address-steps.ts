import type { ServiceHostnames } from "../lib/data/index.ts";
import { addressMark, canvasHostname } from "../lib/domains.ts";
import { refreshPage } from "./api.ts";
import { whenNoDialog } from "./dialogs.ts";
import { dropPrefetched } from "./prefetch.ts";

/**
 * An address on its way to being live (spec 62.7): the page asks about it every few seconds while
 * it is looked at, which also has Nearzero look at its DNS and certificate again, and draws itself
 * again when the address reached its next step, so nobody has to press anything.
 */

const GOING_MS = 4_000;
/** One that waits for a person: a DNS record, or a problem to fix. */
const WAITING_MS = 15_000;
const LATE_MS = 10_000;

let timer: number | undefined;
/** Moves on with every page, so an answer for the last one is never used. */
let turn = 0;
/** What the page was last drawn again for: the same news twice would draw it for ever. */
let drawnFor = "";
/** A redraw waits for a dialog to close: one is enough. */
let waiting = false;
/** The page that was looked at last: another one has nothing drawn yet. */
let path = "";
/** Services this person can't ask about any more (signed out, or taken off the project). */
const refused = new Set<string>();

function shown(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-address-of]")).filter(
    (card) => !refused.has(card.dataset.addressOf ?? ""),
  );
}

function plan(): void {
  window.clearTimeout(timer);
  const cards = shown();
  if (cards.length === 0) return;
  const going = cards.some((card) => card.dataset.addressMark?.startsWith("going"));
  timer = window.setTimeout(() => void look(), going ? GOING_MS : WAITING_MS);
}

/** Where each address of a service stands now, or null when this page can't ask. */
async function read(serviceId: string): Promise<Map<string, string> | null> {
  // Not callApi: that is for what a person does, and tells the page that something changed.
  const response = await fetch(
    `/api/v1/services/${encodeURIComponent(serviceId)}/hostnames?check=1`,
    {
      headers: { accept: "application/json" },
      credentials: "same-origin",
      signal: AbortSignal.timeout(LATE_MS),
    },
  );
  if ([401, 403, 404].includes(response.status)) refused.add(serviceId);
  if (!response.ok) return null;
  const { hostnames } = (await response.json()) as ServiceHostnames;
  // How new an address is goes by Nearzero's clock, as on the page, not by this computer's.
  const answered = Date.parse(response.headers.get("date") ?? "");
  const now = Number.isNaN(answered) ? Date.now() : answered;
  return new Map(
    hostnames.map((entry) => [entry.hostname, addressMark(canvasHostname(entry, now))] as const),
  );
}

async function look(): Promise<void> {
  // A tab nobody looks at asks nothing; it asks as soon as it is looked at.
  if (document.visibilityState !== "visible") return;
  const asked = turn;
  const ids = [...new Set(shown().map((card) => card.dataset.addressOf ?? ""))].filter(Boolean);
  const answers = new Map(
    await Promise.all(ids.map(async (id) => [id, await read(id).catch(() => null)] as const)),
  );
  if (asked !== turn) return;
  const news = shown().flatMap((card) => {
    const host = card.dataset.addressHost ?? "";
    const now = answers.get(card.dataset.addressOf ?? "")?.get(host);
    return now !== undefined && now !== card.dataset.addressMark ? [`${host} ${now}`] : [];
  });
  const moved = news.join("\n");
  // Not under an open menu or a card that is being moved: the next look draws it then.
  const inHand = document.querySelector("[data-menu]:popover-open, [data-dragging]");
  if (moved === "") drawnFor = "";
  else if (moved !== drawnFor && !inHand && !waiting) {
    waiting = true;
    dropPrefetched();
    whenNoDialog(() => {
      if (asked !== turn) return;
      waiting = false;
      drawnFor = moved;
      void refreshPage({ keepTyped: true });
    });
  }
  plan();
}

export function initAddressSteps(): void {
  document.addEventListener("astro:after-swap", () => {
    turn += 1;
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && shown().length > 0) void look();
  });
}

/** A page was drawn: what isn't live on it is looked at at once, then followed. */
export function watchAddressesOnPage(): void {
  turn += 1;
  waiting = false;
  refused.clear();
  if (path !== location.pathname) drawnFor = "";
  path = location.pathname;
  window.clearTimeout(timer);
  if (shown().length > 0) timer = window.setTimeout(() => void look(), 400);
}
