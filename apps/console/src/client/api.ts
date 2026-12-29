import { navigate } from "astro:transitions/client";
import { INVITABLE_ROLES } from "@nearzero/shared/browser";
import { ApiError, apiErrorFrom, unreachableError } from "../lib/api-error.ts";
import { secureAccountPath } from "../lib/next-step.ts";
import { jsonNumber } from "../lib/number-fields.ts";
import { isSecret } from "./secret-fields.ts";
import { showToast } from "./toasts.ts";

/**
 * Browser calls to the Nearzero API through the console's /api/v1 proxy, and forms that send
 * themselves there (spec 04 4.6 to 4.8, 19.9). A form opts in with
 *   data-api="PATCH /me"
 * and its named fields become the JSON body: text as strings, `data-json="bool"` checkboxes,
 * radio buttons (and hidden "true" or "false") as true/false, `data-json="list"` checkboxes as arrays of their ticked values, `data-json="number"`
 * as numbers (empty as null, and text that isn't a number as typed, for the API to refuse:
 * lib/number-fields.ts), a ticked `data-json="null"` checkbox as null under its name (unticked,
 * it says nothing), and `data-omit-empty` leaves an empty field out. A refusal puts each
 * field's message under that field (dotted paths match `name`) and anything else in the form's
 * [data-form-error]. On success the form fires `nz:api-success` with the answer; by default
 * (`data-api-then="reload"`) it shows the answer's message as a toast and reloads the page's
 * data in place.
 */

export async function callApi<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  init: { raw?: Blob; contentType?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  let payload: BodyInit | undefined;
  if (init.raw) {
    payload = init.raw;
    headers["content-type"] = init.contentType ?? init.raw.type;
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method,
      headers,
      body: payload,
      credentials: "same-origin",
    });
  } catch {
    throw unreachableError();
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const problem = apiErrorFrom(response.status, parsed);
    // The workspace started asking for two-factor or single sign-on while this page was open
    // (spec 49.3): go and do it, then come back here.
    if (problem.code === "sign_in_step_required") {
      location.assign(secureAccountPath(location.pathname + location.search));
    }
    throw problem;
  }
  document.dispatchEvent(new CustomEvent("nz:changed"));
  return parsed as T;
}

/** How Astro names an element that stays through a page change. */
const PERSIST = "data-astro-transition-persist";

let keptScroll: number | null = null;
/** The page being refreshed with what is typed on it kept, until it is redrawn. */
let keepingTyped: string | null = null;
/** What was typed and not saved yet, and where the cursor was, just before the redraw. */
let keptTyped: TypedFields | null = null;
/** The menu that was open just before the redraw: opened while the page's data was on its way. */
let keptMenu: string | null = null;

/** The dialogs that were open just before the redraw, opened while its data was on its way. */
let keptDialogs: KeptDialog[] = [];

/**
 * What someone is in the middle of that the page's own code drew: an open variables editor, ports
 * and mounts with changed rows, a repository's watch paths. The redrawn page has none of it, so
 * the part itself goes along with every refresh of the page until it is saved or closed.
 */
const IN_PROGRESS = "[data-vars][data-editing][id], form[data-changed][id]";
/** The page being refreshed in place, until it is redrawn. */
let refreshing: string | null = null;
/** The part whose save the refresh follows (null: an action that saves none), if it says so. */
let savedPart: HTMLElement | null | undefined;
let keptParts: KeptParts | null = null;

interface KeptParts {
  parts: HTMLElement[];
  focus: { field: HTMLElement; start: number | null; end: number | null; top: number } | null;
}

interface KeptDialog {
  dialog: HTMLDialogElement;
  focus: Element | null;
}

interface TypedFields {
  fields: { id: string; value: string; checked: boolean | null }[];
  focus: { id: string; start: number | null; end: number | null } | null;
}

/** The page change on its way that someone asked for: a link, a filter, the environment menu. */
let leaving: AbortSignal | null = null;

/** Notes a page change that isn't a refresh, or (null) that it ended or was given up. */
export function setLeaving(signal: AbortSignal | null): void {
  leaving = signal;
}

/** Whether the navigation starting now only redraws this page with what is typed on it kept. */
export function keepsTyping(to: URL): boolean {
  return keepingTyped !== null && keepingTyped === to.pathname;
}

/**
 * Takes the open dialogs into the redrawn page as they are, with what is typed in them. One the
 * new page doesn't have any more goes with the old one.
 */
function carryDialogs(next: Document): KeptDialog[] {
  const carried: KeptDialog[] = [];
  for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open][id]")) {
    const place = next.getElementById(dialog.id);
    if (!place) continue;
    // Astro moves an element that both pages mark with the same name (its transition:persist).
    dialog.setAttribute(PERSIST, dialog.id);
    place.setAttribute(PERSIST, dialog.id);
    const active = document.activeElement;
    carried.push({ dialog, focus: active && dialog.contains(active) ? active : null });
  }
  return carried;
}

/** Takes the parts someone is in the middle of into the redrawn page, as open dialogs go. */
function carryParts(next: Document, saved: HTMLElement | null): KeptParts {
  const parts: HTMLElement[] = [];
  for (const part of document.querySelectorAll<HTMLElement>(IN_PROGRESS)) {
    const place = next.getElementById(part.id);
    if (!place || part === saved || part.closest("dialog")) continue;
    // What the page knows of it now, like that a version runs since, so its save offers Redeploy.
    for (const { name, value } of place.attributes)
      if (name.startsWith("data-")) part.setAttribute(name, value);
    part.setAttribute(PERSIST, part.id);
    place.setAttribute(PERSIST, part.id);
    parts.push(part);
  }
  const field = document.activeElement;
  if (!(field instanceof HTMLElement) || !parts.some((part) => part.contains(field)))
    return { parts, focus: null };
  const text = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
  return {
    parts,
    focus: {
      field,
      start: text ? field.selectionStart : null,
      end: text ? field.selectionEnd : null,
      top: field.scrollTop,
    },
  };
}

/** Puts the cursor back where it was in them: moving an element takes the focus from it. */
function settleParts({ parts, focus }: KeptParts): void {
  for (const part of parts) part.removeAttribute(PERSIST);
  if (!focus?.field.isConnected) return;
  const { field, start, end, top } = focus;
  field.focus({ preventScroll: true });
  if (
    start !== null &&
    (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
  ) {
    field.setSelectionRange(start, end);
  }
  field.scrollTop = top;
}

/** Shows them again: leaving the old page took them from the top layer. */
function showCarried({ dialog, focus }: KeptDialog): void {
  dialog.removeAttribute(PERSIST);
  if (!dialog.isConnected) return;
  dialog.removeAttribute("open");
  dialog.showModal();
  if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
}

/**
 * The fields with an id that differ from what the page came with, outside dialogs, the parts
 * that go along themselves and the part that was just saved. A chosen file can't be put back.
 */
function typedFields(saved: HTMLElement | null = null): TypedFields {
  const goesAlong = `dialog, ${IN_PROGRESS}`;
  const leftOut = (element: Element) =>
    element.closest(goesAlong) !== null || saved?.contains(element) === true;
  const fields: TypedFields["fields"] = [];
  for (const select of document.querySelectorAll<HTMLSelectElement>("select[id]")) {
    if (leftOut(select) || select.multiple) continue;
    const picked = select.selectedOptions[0];
    const came = [...select.options].find((option) => option.defaultSelected) ?? select.options[0];
    if (picked && picked !== came)
      fields.push({ id: select.id, value: select.value, checked: null });
  }
  for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "input[id], textarea[id]",
  )) {
    if (leftOut(field) || field.type === "file") continue;
    if (field instanceof HTMLInputElement && ["checkbox", "radio"].includes(field.type)) {
      if (field.checked !== field.defaultChecked) {
        fields.push({ id: field.id, value: field.value, checked: field.checked });
      }
    } else if (field.value !== field.defaultValue) {
      fields.push({ id: field.id, value: field.value, checked: null });
    }
  }
  const active = document.activeElement;
  let focus: TypedFields["focus"] = null;
  if (active instanceof HTMLElement && active.id && !leftOut(active)) {
    const text = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
    focus = {
      id: active.id,
      start: text ? active.selectionStart : null,
      end: text ? active.selectionEnd : null,
    };
  }
  return { fields, focus };
}

/** Puts back what was typed. `input` tells the page's scripts, as typing it did. */
function restoreTyped(kept: TypedFields): void {
  for (const item of kept.fields) {
    const field = document.getElementById(item.id);
    if (field instanceof HTMLSelectElement) {
      if (![...field.options].some((option) => option.value === item.value)) continue;
      field.value = item.value;
      // Not `change`: a menu can save as it changes. This is for what a choice shows and hides.
      field.dispatchEvent(new CustomEvent("nz:picked-again", { bubbles: true }));
      continue;
    }
    if (field instanceof HTMLInputElement && item.checked !== null) field.checked = item.checked;
    else if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
      field.value = item.value;
    } else continue;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (!kept.focus || (document.activeElement && document.activeElement !== document.body)) return;
  const field = document.getElementById(kept.focus.id);
  if (!field) return;
  field.focus({ preventScroll: true });
  if (
    kept.focus.start !== null &&
    (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
  ) {
    field.setSelectionRange(kept.focus.start, kept.focus.end);
  }
}

/**
 * Loads this page's data again in place (in-app navigation), keeping the scroll position and
 * which folds are open (C3-04: Create URL kept Deployment settings open on the new URL), and
 * the parts someone is in the middle of (an open variables editor, changed ports and mounts).
 * `saved` names the form a refresh follows: what is typed outside it stays, and it shows what
 * was saved (null: an action that saves nothing on the page).
 * `keepTyped` also keeps what was typed in the page's fields and not saved, the cursor and a menu
 * opened in the meantime: for a refresh the person didn't ask for, or one that saved something
 * else on the page. Someone on the way to another page is left alone: only one navigation goes
 * on at a time, so a refresh would call them back.
 */
export async function refreshPage(
  options: { keepTyped?: boolean; saved?: HTMLElement | null } = {},
): Promise<void> {
  if (leaving && !leaving.aborted) return;
  const routed = document.querySelector('meta[name="astro-view-transitions-enabled"]') !== null;
  if (!routed) {
    location.reload();
    return;
  }
  keptScroll = window.scrollY;
  refreshing = location.pathname;
  savedPart = options.saved;
  keepingTyped = options.keepTyped ? location.pathname : null;
  await navigate(location.pathname + location.search, { history: "replace" });
}

/**
 * The page's folds by name: the id, or for one without the words it carries and where it is. In a
 * dialog only those with an id: it starts afresh each time it opens. Two of the same name stay
 * as the page draws them.
 */
function foldsByName(page: Document): Map<string, HTMLDetailsElement> {
  const folds = new Map<string, HTMLDetailsElement>();
  const twice = new Set<string>();
  for (const fold of page.querySelectorAll<HTMLDetailsElement>("details")) {
    if (!fold.id && (fold.hidden || fold.closest("dialog"))) continue;
    const summary = fold.querySelector("summary");
    const words = summary?.querySelector("h2, h3, h4") ?? summary;
    const name = fold.id || `${fold.closest("[id]")?.id ?? ""} ${words?.textContent?.trim() ?? ""}`;
    if (folds.has(name)) twice.add(name);
    folds.set(name, fold);
  }
  for (const name of twice) folds.delete(name);
  return folds;
}

/**
 * Opens and closes the folds of the page on its way as the person has them now. In the page
 * before it is shown: opened later they would slide open again, and take no cursor meanwhile.
 */
function keepFolds(next: Document): void {
  const now = foldsByName(document);
  for (const [name, fold] of foldsByName(next)) fold.open = now.get(name)?.open ?? fold.open;
}

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

function fieldsOf(form: HTMLFormElement): Field[] {
  return Array.from(form.elements).filter(
    (element): element is Field =>
      (element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement) &&
      Boolean(element.name) &&
      !element.disabled &&
      !element.closest("[hidden], [inert]"),
  );
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (typeof next !== "object" || next === null || Array.isArray(next)) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1] as string] = value;
}

/** The form's fields as a JSON body (see the module comment for the rules). */
export function formBody(form: HTMLFormElement): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const lists = new Map<string, string[]>();
  for (const field of fieldsOf(form)) {
    const kind = field.dataset.json;
    if (field instanceof HTMLInputElement && field.type === "checkbox") {
      if (kind === "list") {
        const list = lists.get(field.name) ?? [];
        if (field.checked) list.push(field.value);
        lists.set(field.name, list);
      } else if (kind === "null") {
        // "Remove what is saved": null where the API tells an empty text from a removal.
        if (field.checked) setPath(body, field.name, null);
      } else {
        setPath(body, field.name, field.checked);
      }
      continue;
    }
    if (field instanceof HTMLInputElement && field.type === "radio") {
      if (!field.checked) continue;
      if (kind === "bool") {
        setPath(body, field.name, field.value === "true");
        continue;
      }
      const own = kind === "role" && !(INVITABLE_ROLES as readonly string[]).includes(field.value);
      // One of the workspace's own roles is a kind of member, sent by its id (spec 51.9).
      setPath(body, field.name, own ? "member" : field.value);
      if (kind === "role") {
        setPath(body, field.dataset.jsonCustom ?? "customRoleId", own ? field.value : null);
      }
      continue;
    }
    if (field instanceof HTMLInputElement && field.type === "file") continue;
    const value =
      // As typed: a space at either end can be part of a password.
      isSecret(field) ? field.value : field.value.trim();
    if (value === "" && field.dataset.omitEmpty !== undefined) continue;
    if (kind === "bool") {
      setPath(body, field.name, value === "true");
    } else if (kind === "number") {
      const unreadable = field instanceof HTMLInputElement && field.validity.badInput;
      setPath(body, field.name, jsonNumber(value, unreadable));
    } else setPath(body, field.name, value);
  }
  for (const [name, list] of lists) setPath(body, name, list);
  return body;
}

export function clearErrors(form: HTMLFormElement): void {
  for (const slot of form.querySelectorAll<HTMLElement>("[data-field-error]")) {
    slot.hidden = true;
    slot.textContent = "";
  }
  for (const field of form.querySelectorAll("[aria-invalid]"))
    field.removeAttribute("aria-invalid");
  const general = form.querySelector<HTMLElement>("[data-form-error]");
  if (general) general.hidden = true;
}

export function showFormError(form: HTMLFormElement, message: string): void {
  const general = form.querySelector<HTMLElement>("[data-form-error]");
  const text = general?.querySelector<HTMLElement>("[data-form-error-text]") ?? general;
  if (general && text) {
    text.textContent = message;
    general.hidden = false;
    general.scrollIntoView?.({ block: "nearest" });
  } else {
    showToast(message, { tone: "error" });
  }
}

/** Shows an API refusal on a form: per field where it names one, else at the top. */
export function showErrors(form: HTMLFormElement, error: ApiError): void {
  clearErrors(form);
  let shown = false;
  let first: Field | null = null;
  for (const [path, message] of Object.entries(error.fields)) {
    const field = form.querySelector<Field>(`[name="${CSS.escape(path)}"]`);
    const slot = field?.closest("[data-field]")?.querySelector<HTMLElement>("[data-field-error]");
    if (!field || !slot || field.closest("[hidden]")) continue;
    field.setAttribute("aria-invalid", "true");
    slot.textContent = message;
    slot.hidden = false;
    shown = true;
    first ??= field;
  }
  if (!shown) showFormError(form, error.message);
  first?.focus();
}

export function setBusy(form: HTMLFormElement, busy: boolean): void {
  // form.elements also holds submit buttons outside the form that name it (form="...").
  for (const button of form.elements) {
    if (!(button instanceof HTMLButtonElement) || button.type !== "submit") continue;
    if (busy) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
  }
  form.toggleAttribute("data-busy", busy);
}

export function asApiError(error: unknown): ApiError {
  return error instanceof ApiError
    ? error
    : new ApiError({ status: 0, code: "internal", message: "Something went wrong. Try again." });
}

/**
 * Fills "{name}" in a form's API path from its field of that name, which then stays out of the
 * body: `data-api="PATCH /workspace/members/{personId}"`.
 */
function fillPath(template: string, form: HTMLFormElement, body: unknown): string {
  return template.replace(/\{([\w.-]+)\}/g, (_match, name: string) => {
    const field = form.querySelector<HTMLInputElement>(`[name="${CSS.escape(name)}"]`);
    if (body && typeof body === "object") delete (body as Record<string, unknown>)[name];
    return encodeURIComponent(field?.value ?? "");
  });
}

/** Sends a [data-api] form now (also used by code that builds its own body). */
export async function sendForm(
  form: HTMLFormElement,
  body: unknown = formBody(form),
): Promise<unknown> {
  const [method = "POST", template = "/"] = (form.dataset.api ?? "").split(/\s+/);
  const path = fillPath(template, form, body);
  setBusy(form, true);
  clearErrors(form);
  try {
    const answer = await callApi(method, path, method === "DELETE" ? undefined : body);
    form.dispatchEvent(new CustomEvent("nz:api-success", { detail: answer, bubbles: true }));
    const then = form.dataset.apiThen ?? "reload";
    if (then === "reload") {
      const message =
        form.dataset.apiToast ??
        (typeof (answer as { message?: unknown })?.message === "string"
          ? (answer as { message: string }).message
          : null);
      if (message) showToast(message, { tone: "success" });
      form.closest("dialog")?.close();
      // What is typed elsewhere on the page stays.
      await refreshPage(
        form.dataset.apiKeepTyped !== undefined ? { keepTyped: true } : { saved: form },
      );
    }
    return answer;
  } catch (error) {
    const problem = asApiError(error);
    showErrors(form, problem);
    form.dispatchEvent(new CustomEvent("nz:api-error", { detail: problem, bubbles: true }));
    return undefined;
  } finally {
    setBusy(form, false);
  }
}

export function initApiForms(): void {
  // Runs after forms.ts, which stops invalid forms in the capture phase.
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.dataset.api === undefined) return;
    event.preventDefault();
    if (form.hasAttribute("data-busy") || form.dataset.apiManual !== undefined) return;
    void sendForm(form);
  });

  // Taken at the last moment: typing goes on while the page's data is on its way.
  document.addEventListener("astro:before-swap", (event) => {
    const { to, newDocument } = event as Event & { to?: URL; newDocument?: Document };
    const redraw = to !== undefined && keepsTyping(to);
    const inPlace = to !== undefined && refreshing === to.pathname;
    // Another page took the refresh's place: it starts at its own top, with its own folds.
    if (!inPlace) keptScroll = null;
    if (inPlace && newDocument) keepFolds(newDocument);
    keptTyped = redraw
      ? typedFields()
      : inPlace && savedPart !== undefined
        ? typedFields(savedPart)
        : null;
    keptMenu = redraw
      ? (document.querySelector<HTMLElement>("[data-menu][id]:popover-open")?.id ?? null)
      : null;
    keptDialogs = redraw && newDocument ? carryDialogs(newDocument) : [];
    keptParts = newDocument && inPlace ? carryParts(newDocument, savedPart ?? null) : null;
    keepingTyped = null;
    refreshing = null;
    savedPart = undefined;
  });
  // Put back at once, so the next key typed lands in the same field.
  document.addEventListener("astro:after-swap", () => {
    setLeaving(null);
    if (keptParts) settleParts(keptParts);
    keptParts = null;
    if (keptTyped) restoreTyped(keptTyped);
    keptTyped = null;
    const menu = keptMenu ? document.getElementById(keptMenu) : null;
    if (menu?.matches("[data-menu]:not(:popover-open)")) menu.showPopover();
    keptMenu = null;
    for (const kept of keptDialogs) showCarried(kept);
    keptDialogs = [];
  });
  document.addEventListener("astro:page-load", () => {
    if (keptScroll === null) return;
    const y = keptScroll;
    keptScroll = null;
    window.scrollTo(0, y);
  });
}
