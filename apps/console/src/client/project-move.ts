import { navigate } from "astro:transitions/client";
import type { MovePlan, MoveTargetView, ProjectMoveView } from "@nearzero/shared";
import { iconSvg } from "../lib/icons.ts";
import {
  choiceOf,
  moveDetail,
  moveEnded,
  moveItemDetail,
  moveItemLook,
  moveSummary,
  moveTitle,
  planItemDetail,
  serverOptions,
} from "../lib/project-moves.ts";
import { asApiError, callApi, refreshPage } from "./api.ts";
import { openDialog, whenNoDialog } from "./dialogs.ts";
import { syncRows } from "./live-list.ts";
import { showToast } from "./toasts.ts";

/**
 * Moving a project to another workspace (spec 55.6): asks where to, shows what the server says
 * will happen for the choices made (each change asks it again), takes the typed name, then
 * follows the move. It can be closed while the move goes on: the page then follows it, and the
 * project's menu opens the dialog again.
 */

interface State {
  projectId: string;
  projectName: string;
  targets: MoveTargetView[];
  plan: MovePlan | null;
  /** Counts the plans asked for, so an answer that was overtaken is dropped. */
  asked: number;
  asking: boolean;
  /** The move was asked for and hasn't been answered yet. */
  starting: boolean;
  moveId: string | null;
  move: ProjectMoveView | null;
  /** How many times in a row it couldn't be read. */
  missed: number;
  timer: number;
}

let state: State | null = null;
const POLL_MS = 1000;
const PAGE_POLL_MS = 3000;
/** Unanswered this often in a row, the dialog says so. */
const MISSES_SHOWN = 5;

/** The moves this person started or opened here: how each one ends is told on any page. */
const theirs = new Set<string>();
/** The moves followed without the dialog, by id. */
const watched = new Map<string, number>();
/** The moves that ended while they were followed, which no page has to follow again. */
const over = new Set<string>();

const root = () => document.querySelector<HTMLElement>("[data-move]");
const dialogOf = () => root()?.closest("dialog") ?? null;

function part<T extends HTMLElement = HTMLElement>(name: string): T | null {
  return root()?.querySelector<T>(`[data-move-${name}]`) ?? null;
}

function show(view: "loading" | "none" | "form" | "run"): void {
  for (const name of ["loading", "none", "form", "run"] as const) {
    const element = part(name);
    if (element) element.hidden = name !== view;
  }
}

function setTitle(text: string): void {
  const title = dialogOf()?.querySelector<HTMLElement>(".nz-dialog-title");
  if (title) title.textContent = text;
}

function note(text: string, tone: "error" | "info"): HTMLElement {
  const element = document.createElement("p");
  element.className = tone === "error" ? "nz-inline-error" : "nz-inline-note";
  if (tone === "error") element.innerHTML = iconSvg("alert");
  const span = document.createElement("span");
  span.textContent = text;
  element.append(span);
  return element;
}

function row(name: string, detail: string, mark?: { label: string; pill: string }): HTMLElement {
  const item = document.createElement("li");
  item.className = "nz-teardown-row";
  const title = document.createElement("span");
  title.className = "nz-truncate font-medium";
  title.textContent = name;
  const dim = document.createElement("span");
  dim.className = "nz-dim nz-truncate";
  dim.textContent = detail;
  dim.title = detail;
  const marks = document.createElement("span");
  marks.className = "nz-teardown-marks";
  if (mark) {
    const pill = document.createElement("span");
    pill.className = "nz-pill";
    pill.dataset.status = mark.pill;
    pill.textContent = mark.label;
    marks.append(pill);
  }
  item.append(title, dim, marks);
  return item;
}

function fill(
  select: HTMLSelectElement,
  options: { value: string; label: string; selected?: boolean; disabled?: boolean }[],
): void {
  select.replaceChildren(
    ...options.map((option) => {
      const element = document.createElement("option");
      element.value = option.value;
      element.textContent = option.label;
      element.selected = option.selected === true;
      element.disabled = option.disabled === true;
      return element;
    }),
  );
}

function formError(message: string | null): void {
  const general = part("form")?.querySelector<HTMLElement>("[data-form-error]");
  const text = general?.querySelector<HTMLElement>("[data-form-error-text]");
  if (!general || !text) return;
  text.textContent = message ?? "";
  general.hidden = message === null;
}

function nameField(): HTMLInputElement | null {
  return part("form")?.querySelector<HTMLInputElement>('input[name="confirm"]') ?? null;
}

function syncSubmit(): void {
  const button = part<HTMLButtonElement>("submit");
  if (!button || !state) return;
  const { plan } = state;
  button.disabled =
    state.asking || !plan?.canMove || nameField()?.value.trim() !== plan.project.name;
}

// ---- Choosing

function choices(): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const select of root()?.querySelectorAll<HTMLSelectElement>("[data-move-server]") ?? []) {
    const choice = choiceOf(select.value);
    if (choice && select.dataset.moveServer) servers[select.dataset.moveServer] = choice;
  }
  const destination = part<HTMLSelectElement>("destination");
  return {
    servers,
    ...(state?.plan && state.plan.schedules > 0 && destination
      ? { destinationId: destination.value || null }
      : {}),
    deleteOld: part<HTMLInputElement>("delete")?.checked === true,
  };
}

/** Asks what these choices do. A new workspace starts from the server's own proposal. */
async function askPlan(fresh: boolean, problem?: string): Promise<void> {
  if (!state) return;
  const current = state;
  const workspaceId = part<HTMLSelectElement>("workspace")?.value;
  if (!workspaceId) return;
  const body = { workspaceId, ...(fresh ? {} : choices()) };
  current.asking = true;
  const asked = ++current.asked;
  formError(null);
  const busy = part("busy");
  if (busy) busy.hidden = false;
  if (fresh) {
    current.plan = null;
    const shown = part("plan");
    if (shown) shown.hidden = true;
  }
  syncSubmit();
  try {
    const { plan } = await callApi<{ plan: MovePlan }>(
      "POST",
      `/projects/${encodeURIComponent(current.projectId)}/move-plan`,
      body,
    );
    if (state !== current || current.asked !== asked) return;
    current.plan = plan;
    renderPlan(plan, problem);
  } catch (error) {
    if (state !== current || current.asked !== asked) return;
    formError(asApiError(error).message);
  } finally {
    if (state === current && current.asked === asked) {
      current.asking = false;
      if (busy) busy.hidden = true;
      syncSubmit();
    }
  }
}

function serverRow(plan: MovePlan, server: MovePlan["servers"][number]): HTMLElement | null {
  const template = dialogOf()?.querySelector<HTMLTemplateElement>("template[data-move-server-row]");
  const field = template?.content.firstElementChild?.cloneNode(true) as HTMLElement | undefined;
  const label = field?.querySelector("label");
  const select = field?.querySelector("select");
  const why = field?.querySelector<HTMLElement>("[data-move-why]");
  if (!field || !label || !select || !why) return null;
  const id = `nz-move-server-${server.id}`;
  select.id = id;
  label.htmlFor = id;
  label.textContent = `${server.name} · ${server.services} ${server.services === 1 ? "service" : "services"}`;
  select.dataset.moveServer = server.id;
  const options = serverOptions(plan, server.id);
  fill(select, options.length > 0 ? options : [{ value: "", label: "No server to copy it to" }]);
  select.disabled = options.length < 2;
  why.hidden = server.bringRefusal === null;
  const bubble = why.querySelector<HTMLElement>("[data-infotip-bubble]");
  const button = why.querySelector<HTMLElement>("[data-infotip-button]");
  if (bubble && button) {
    bubble.id = `${id}-why`;
    button.setAttribute("aria-describedby", bubble.id);
    bubble.textContent = server.bringRefusal ?? "";
  }
  return field;
}

function renderPlan(plan: MovePlan, problem?: string): void {
  const focused = document.activeElement?.id;
  // What stands in the way now says it better than the refusal it caused.
  const refusal = plan.blockers.length === 0 ? problem : undefined;
  part("problems")?.replaceChildren(
    ...(refusal ? [note(refusal, "error")] : []),
    ...plan.blockers.map((text) => note(text, "error")),
    ...plan.notCopied.map((item) =>
      note(`${item.service}: ${item.what} isn't copied. ${item.reason}`, "info"),
    ),
  );
  part("servers")?.replaceChildren(
    ...plan.servers.flatMap((server) => serverRow(plan, server) ?? []),
  );
  const backups = part("backups");
  if (backups) backups.hidden = plan.schedules === 0;
  const destination = part<HTMLSelectElement>("destination");
  if (destination) {
    fill(destination, [
      ...plan.destinations.map((item) => ({
        value: item.id,
        label: item.name,
        selected: item.id === plan.destinationId,
      })),
      { value: "", label: "Nowhere, remove the schedules", selected: plan.destinationId === null },
    ]);
  }
  const deleting = part("delete-row");
  if (deleting) deleting.hidden = !plan.items.some((item) => item.way === "copy");
  const summary = part("summary");
  if (summary) summary.textContent = moveSummary(plan);
  const list = part("services");
  if (list) {
    list.replaceChildren(...plan.items.map((item) => row(item.name, planItemDetail(item))));
    list.hidden = plan.items.length === 0;
  }
  const changes = [
    ...plan.dns.map((item) =>
      item.address
        ? `Point ${item.host} at ${item.address} once it has moved.`
        : `Point ${item.host} at the new server once it has moved.`,
    ),
    ...plan.changes,
  ];
  const details = part<HTMLDetailsElement>("changes");
  if (details) details.hidden = changes.length === 0;
  const changesLabel = part("changes-label");
  if (changesLabel) changesLabel.textContent = `What changes (${changes.length})`;
  part("changes-list")?.replaceChildren(
    ...changes.map((text) => {
      const item = document.createElement("li");
      item.textContent = text;
      return item;
    }),
  );
  const field = part("confirm-field");
  if (field) field.hidden = !plan.canMove;
  const label = part("confirm-label");
  if (label) label.textContent = `Type ${plan.project.name} to confirm`;
  const shown = part("plan");
  if (shown) shown.hidden = false;
  // The choice that asked for this plan was drawn again: give it the focus back.
  if (focused?.startsWith("nz-move-server-")) document.getElementById(focused)?.focus();
}

async function submit(): Promise<void> {
  if (!state?.plan?.canMove) return;
  const current = state;
  const plan = state.plan;
  const button = part<HTMLButtonElement>("submit");
  if (button?.disabled || button?.getAttribute("aria-disabled") === "true") return;
  button?.setAttribute("aria-disabled", "true");
  formError(null);
  current.starting = true;
  try {
    const { move } = await callApi<{ move: ProjectMoveView }>(
      "POST",
      `/projects/${encodeURIComponent(current.projectId)}/move`,
      {
        workspaceId: plan.to.id,
        ...choices(),
        fingerprint: plan.fingerprint,
        confirm: nameField()?.value.trim() ?? "",
      },
    );
    theirs.add(move.id);
    // Closed, or opened for another project, before the answer came: the page follows it.
    if (state !== current || !dialogOf()?.open) {
      if (state === current) state = null;
      showMoving(move.id, current.projectId);
      return;
    }
    renderMove(move);
    follow(move.id);
    // The button that had the focus is gone.
    part("run")?.querySelector<HTMLElement>("[data-dialog-close]")?.focus();
  } catch (error) {
    current.starting = false;
    const problem = asApiError(error);
    if (state !== current || !dialogOf()?.open) {
      if (state === current) state = null;
      showToast(`${current.projectName}: ${problem.message}`, { tone: "error", persist: true });
      return;
    }
    // Something changed since the plan: show the new one with the reason above it.
    if (problem.code === "conflict") await askPlan(false, problem.message);
    else formError(problem.fields.confirm ?? problem.message);
  } finally {
    current.starting = false;
    button?.removeAttribute("aria-disabled");
  }
}

// ---- Following

function renderMove(move: ProjectMoveView): void {
  if (!state) return;
  state.move = move;
  setTitle(moveTitle(move));
  const message = part("message");
  if (message) message.textContent = move.message;
  const detail = part("detail");
  const text = moveDetail(move);
  if (detail) {
    detail.textContent = text ?? "";
    detail.hidden = text === null;
  }
  const items = part("items");
  syncRows(
    items,
    move.items.map((item) => row(item.name, moveItemDetail(item), moveItemLook(move, item))),
  );
  if (items) {
    // Nothing moved: what each one did on the way there says nothing any more.
    items.hidden = move.items.length === 0 || (move.state !== "running" && !move.switched);
  }
  part("notes")?.replaceChildren(...move.notes.map((item) => note(item, "info")));
  const cancel = part<HTMLButtonElement>("cancel");
  if (cancel) {
    cancel.hidden = !move.canCancel && !(move.cancelling && move.state === "running");
    cancel.disabled = !move.canCancel;
    cancel.textContent = move.cancelling ? "Cancelling…" : "Cancel the move";
  }
  const again = part("again");
  if (again) again.hidden = move.state === "running" || move.state === "done";
  const go = part("go");
  if (go) {
    go.hidden = move.state !== "done" || move.to.slug === null;
    go.textContent = `Open it in ${move.to.name}`;
  }
  show("run");
}

const readMove = async (moveId: string) =>
  (await callApi<{ move: ProjectMoveView }>("GET", `/project-moves/${encodeURIComponent(moveId)}`))
    .move;

const isRefused = (code: string) => ["not_found", "forbidden", "unauthenticated"].includes(code);

/** Follows a move in the open dialog. */
function follow(moveId: string): void {
  if (!state) return;
  const current = state;
  current.moveId = moveId;
  current.missed = 0;
  theirs.add(moveId);
  unwatch(moveId);
  window.clearTimeout(current.timer);
  const tick = async () => {
    if (state !== current) return;
    try {
      const move = await readMove(moveId);
      if (state !== current) return;
      current.missed = 0;
      renderMove(move);
      if (move.state !== "running") {
        theirs.delete(moveId);
        over.add(moveId);
        return;
      }
    } catch (error) {
      if (state !== current) return;
      const problem = asApiError(error);
      if (isRefused(problem.code)) {
        dialogOf()?.close();
        showToast(problem.message, { tone: "error" });
        return;
      }
      // Nearzero may be restarting: it asks again, and says so when that takes long.
      if (++current.missed === MISSES_SHOWN) {
        if (!current.move) {
          dialogOf()?.close();
          showToast(problem.message, { tone: "error" });
          return;
        }
        const detail = part("detail");
        if (detail) {
          detail.textContent = `${problem.message} Trying again…`;
          detail.hidden = false;
        }
      }
    }
    current.timer = window.setTimeout(tick, POLL_MS);
  };
  void tick();
}

function unwatch(moveId: string): void {
  window.clearTimeout(watched.get(moveId));
  watched.delete(moveId);
}

/** Follows a move without the dialog, until it ends or the page is left. */
function watch(moveId: string): void {
  if (watched.has(moveId) || over.has(moveId)) return;
  const tick = async () => {
    if (!watched.has(moveId)) return;
    try {
      const move = await readMove(moveId);
      if (!watched.has(moveId)) return;
      if (move.state !== "running") {
        unwatch(moveId);
        await ended(move);
        return;
      }
    } catch (error) {
      if (!watched.has(moveId)) return;
      if (isRefused(asApiError(error).code)) {
        unwatch(moveId);
        theirs.delete(moveId);
        return;
      }
    }
    watched.set(moveId, window.setTimeout(tick, PAGE_POLL_MS));
  };
  watched.set(moveId, window.setTimeout(tick, PAGE_POLL_MS));
}

/** The moves this page says are running, which its menus and banners open the dialog for. */
const shownMoves = () =>
  [...document.querySelectorAll<HTMLElement>("[data-move-open][data-move-id]")].flatMap(
    (element) => element.dataset.moveId || [],
  );

const isInside = (projectId: string) =>
  location.pathname.includes(`/projects/${encodeURIComponent(projectId)}`);

const showsProject = (projectId: string) =>
  isInside(projectId) ||
  document.querySelector(`[data-move-open][data-project-id="${CSS.escape(projectId)}"]`) !== null;

/** Follows on without the dialog. A page that shows the project as it was is drawn again. */
function showMoving(moveId: string, projectId: string): void {
  watch(moveId);
  if (!shownMoves().includes(moveId) && showsProject(projectId)) {
    whenNoDialog(() => void refreshPage({ keepTyped: true }));
  }
}

/** A move is over: the page shows the project where it is now, or that it left. */
async function ended(move: ProjectMoveView): Promise<void> {
  over.add(move.id);
  if (theirs.delete(move.id)) {
    const { text, tone } = moveEnded(move);
    showToast(text, { tone, persist: tone !== "success" });
  }
  await redrawAfter(move);
}

async function redrawAfter(move: ProjectMoveView): Promise<void> {
  if (move.switched && isInside(move.project.id)) {
    await navigate(location.pathname.split("/").slice(0, 4).join("/"));
    return;
  }
  if (showsProject(move.project.id)) {
    whenNoDialog(() => void refreshPage({ keepTyped: true }));
  }
}

async function goThere(): Promise<void> {
  const move = state?.move;
  if (!move?.to.slug) return;
  const button = part("go");
  button?.setAttribute("aria-disabled", "true");
  try {
    const { workspaces } = await callApi<{ workspaces: { id: string; slug: string }[] }>(
      "GET",
      "/workspaces",
    );
    const there = workspaces.find((item) => item.slug === move.to.slug);
    if (!there) {
      showToast("You're no longer in that workspace.", { tone: "error" });
      return;
    }
    await callApi("POST", `/workspaces/${encodeURIComponent(there.id)}/switch`);
    forget();
    dialogOf()?.close();
    await navigate(
      `/${encodeURIComponent(there.slug)}/dashboard/projects/${encodeURIComponent(move.project.id)}`,
    );
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button?.removeAttribute("aria-disabled");
  }
}

// ---- Opening

async function loadTargets(): Promise<void> {
  if (!state) return;
  const current = state;
  setTitle(`Move ${current.projectName}`);
  show("loading");
  try {
    const { targets } = await callApi<{ targets: MoveTargetView[] }>(
      "GET",
      `/projects/${encodeURIComponent(current.projectId)}/move-targets`,
    );
    if (state !== current) return;
    current.targets = targets;
    if (targets.length === 0) {
      show("none");
      return;
    }
    const select = part<HTMLSelectElement>("workspace");
    const only = targets.length === 1 && targets[0]?.refusal === null;
    if (select) {
      fill(select, [
        ...(only ? [] : [{ value: "", label: "Choose a workspace", selected: true }]),
        ...targets.map((target) => ({
          value: target.id,
          label: target.name,
          selected: only,
        })),
      ]);
    }
    const input = nameField();
    if (input) input.value = "";
    const deleteOld = part<HTMLInputElement>("delete");
    if (deleteOld) deleteOld.checked = false;
    const changes = part<HTMLDetailsElement>("changes");
    if (changes) changes.open = false;
    const plan = part("plan");
    if (plan) plan.hidden = true;
    formError(null);
    syncSubmit();
    show("form");
    select?.focus();
    if (only) await askPlan(true);
  } catch (error) {
    if (state !== current) return;
    dialogOf()?.close();
    showToast(asApiError(error).message, { tone: "error" });
  }
}

function forget(): void {
  if (state) window.clearTimeout(state.timer);
  state = null;
}

function open(opener: HTMLElement): void {
  const dialog = dialogOf();
  if (!(dialog instanceof HTMLDialogElement)) return;
  if (state?.starting && state.projectId === opener.dataset.projectId) {
    // Closed while it was being asked for: the answer comes into the dialog again.
    openDialog(dialog, opener);
    return;
  }
  forget();
  state = {
    projectId: opener.dataset.projectId ?? "",
    projectName: opener.dataset.projectName ?? "",
    targets: [],
    plan: null,
    asked: 0,
    asking: false,
    starting: false,
    moveId: null,
    move: null,
    missed: 0,
    timer: 0,
  };
  opener.closest<HTMLElement>("[popover]")?.hidePopover();
  setTitle(opener.dataset.moveId ? `Moving ${state.projectName}` : `Move ${state.projectName}`);
  show("loading");
  openDialog(dialog, opener);
  if (opener.dataset.moveId) follow(opener.dataset.moveId);
  else void loadTargets();
}

export function initProjectMove(): void {
  document.addEventListener("click", (event) => {
    const element = event.target as Element | null;
    const opener = element?.closest<HTMLElement>("[data-move-open]");
    if (opener) {
      event.preventDefault();
      open(opener);
      return;
    }
    if (!element?.closest("[data-move]")) return;
    if (element.closest("[data-move-go]")) void goThere();
    if (element.closest("[data-move-again]")) void loadTargets();
    if (element.closest("[data-move-cancel]")) void cancel();
  });

  document.addEventListener("change", (event) => {
    const control = event.target as Element | null;
    if (!control?.closest("[data-move-form]")) return;
    if (control.matches("[data-move-workspace]")) {
      const { value } = control as HTMLSelectElement;
      // Its sign-in rules, say, keep them out of it for now: the reason instead of a plan.
      const refusal = state?.targets.find((target) => target.id === value)?.refusal ?? null;
      if (value && refusal === null) {
        void askPlan(true);
      } else if (state) {
        state.asked++;
        state.asking = false;
        state.plan = null;
        const plan = part("plan");
        if (plan) plan.hidden = true;
        const busy = part("busy");
        if (busy) busy.hidden = true;
        formError(refusal);
        syncSubmit();
      }
    } else if (control.matches("[data-move-server], [data-move-destination], [data-move-delete]")) {
      void askPlan(false);
    }
  });

  document.addEventListener("input", (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.closest("[data-move-form]")) syncSubmit();
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-move-form]")) return;
    event.preventDefault();
    void submit();
  });

  // Closing it after the move ended shows the result in the page; before, the page follows it.
  document.addEventListener(
    "close",
    (event) => {
      const dialog = event.target;
      if (!(dialog instanceof HTMLDialogElement) || dialog !== dialogOf() || !state) return;
      const { move, moveId, projectId, starting } = state;
      // What was asked for is answered to submit(), which tells the page.
      if (starting) return;
      forget();
      if (move && move.state !== "running") void redrawAfter(move);
      else if (moveId) showMoving(moveId, projectId);
    },
    true,
  );

  // The next page follows on: the moves it shows, and those this person started or opened.
  document.addEventListener("astro:before-swap", () => {
    forget();
    for (const moveId of [...watched.keys()]) unwatch(moveId);
  });
  document.addEventListener("astro:page-load", () => {
    if (!location.pathname.includes("/dashboard")) return;
    for (const moveId of new Set([...shownMoves(), ...theirs])) watch(moveId);
  });
}

async function cancel(): Promise<void> {
  if (!state?.moveId) return;
  const current = state;
  const button = part<HTMLButtonElement>("cancel");
  if (button) button.disabled = true;
  try {
    const { move } = await callApi<{ move: ProjectMoveView }>(
      "POST",
      `/project-moves/${encodeURIComponent(current.moveId as string)}/cancel`,
    );
    if (state === current) renderMove(move);
  } catch (error) {
    if (button) button.disabled = false;
    showToast(asApiError(error).message, { tone: "error" });
  }
}
