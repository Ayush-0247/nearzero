import {
  COMMENTS_LEFT_OUT,
  checkRows,
  type EnvRowInput,
  hasSeveralLines,
  looksLikeEnvFile,
  mergePaste,
  ONE_LINE_VALUES,
  publicSecretWarnings,
} from "@nearzero/shared/browser";
import { iconSvg } from "../lib/icons.ts";

/**
 * The variables of the new-application page (spec 6.1, 60.9): rows with Show and remove, "Add
 * variable", and "Paste .env format". Whatever is typed or pasted reaches the app or stops the
 * create with a reason: .env text still in its box is read when the app is created, lines that
 * can't be read stay in the box, a whole file pasted into any row fills the rows, and a value
 * without a name is asked about. Nothing is dropped without a word.
 */

const STILL_THERE =
  "What is left in the box can't be read as NAME=value on one line. Correct it or clear it.";
const UNREAD =
  "Some lines of the .env text can't be read. Correct or remove them, then create the app.";

function envRow(name = "", value = ""): HTMLElement {
  const row = document.createElement("div");
  row.className = "nz-var-edit-row";
  row.dataset.envRow = "";
  const nameInput = document.createElement("input");
  nameInput.className = "nz-input";
  nameInput.placeholder = "NAME";
  nameInput.value = name;
  nameInput.setAttribute("aria-label", "Variable name");
  nameInput.dataset.envName = "";
  const valueInput = document.createElement("input");
  valueInput.className = "nz-input nz-var-value-input nz-masked";
  valueInput.placeholder = "value";
  valueInput.value = value;
  valueInput.setAttribute("aria-label", "Variable value");
  valueInput.dataset.envValue = "";
  for (const input of [nameInput, valueInput]) {
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("data-1p-ignore", "");
    input.setAttribute("data-lpignore", "true");
  }
  const tools = document.createElement("span");
  tools.className = "flex gap-1";
  const show = document.createElement("button");
  show.type = "button";
  show.className = "nz-btn nz-btn--icon";
  show.innerHTML = iconSvg("eye");
  show.setAttribute("aria-label", "Show value");
  show.dataset.envShow = "";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "nz-btn nz-btn--icon";
  remove.innerHTML = iconSvg("trash");
  remove.setAttribute("aria-label", "Remove variable");
  remove.dataset.envRemove = "";
  tools.append(show, remove);
  row.append(nameInput, valueInput, tools);
  return row;
}

function rowsOf(page: HTMLElement): HTMLElement[] {
  return Array.from(page.querySelectorAll<HTMLElement>("[data-env-row]"));
}

function read(row: HTMLElement): EnvRowInput {
  return {
    name: row.querySelector<HTMLInputElement>("[data-env-name]")?.value.trim() ?? "",
    value: row.querySelector<HTMLInputElement>("[data-env-value]")?.value ?? "",
  };
}

function filled(page: HTMLElement): EnvRowInput[] {
  return rowsOf(page)
    .map(read)
    .filter((row) => row.name !== "" || row.value !== "");
}

function pasteBox(page: HTMLElement): { box: HTMLElement; area: HTMLTextAreaElement } | null {
  const box = page.querySelector<HTMLElement>("[data-app-env-paste]");
  const area = box?.querySelector<HTMLTextAreaElement>("[data-app-env-paste-text]");
  return box && area ? { box, area } : null;
}

interface Note {
  text: string;
  tone: "info" | "warn";
}

/** What a paste did, and the names that can't be used as they are, under the rows. */
function notes(page: HTMLElement, items: Note[]): void {
  const slot = page.querySelector<HTMLElement>("[data-app-env-notes]");
  if (!slot) return;
  const warnings = publicSecretWarnings(filled(page).map((row) => row.name)).map(
    (warning): Note => ({
      text: `${warning.message} It must be renamed before the app is created.`,
      tone: "warn",
    }),
  );
  slot.replaceChildren(
    ...[...items, ...warnings].map((item) => {
      const element = document.createElement("p");
      element.className = item.tone === "warn" ? "nz-inline-note nz-warn-note" : "nz-inline-note";
      element.textContent = item.text;
      return element;
    }),
  );
}

/**
 * Reads .env text into the rows. The lines that can't be read stay in the paste box, open, for
 * the person to correct; true when there were none.
 */
function fill(page: HTMLElement, text: string): boolean {
  const merged = mergePaste(filled(page), text);
  page
    .querySelector<HTMLElement>("[data-app-env-rows]")
    ?.replaceChildren(...merged.rows.map((row) => envRow(row.name, row.value)));
  const complete = merged.leftOver === "";
  const paste = pasteBox(page);
  if (paste) {
    paste.area.value = merged.leftOver;
    paste.box.hidden = complete;
  }
  const items: Note[] = [];
  if (merged.added + merged.updated > 0) items.push({ text: merged.summary, tone: "info" });
  if (!complete) items.push({ text: STILL_THERE, tone: "warn" });
  if (merged.commentsLeftOut) items.push({ text: COMMENTS_LEFT_OUT, tone: "info" });
  notes(page, items);
  return complete;
}

/**
 * The variables the app is created with, or why it can't be yet. Text still in the paste box is
 * read first, so "Add these" is never needed for it to count.
 */
export function typedVariables(
  page: HTMLElement,
): { ok: true; variables: EnvRowInput[] } | { ok: false; message: string } {
  const paste = pasteBox(page);
  if (paste?.area.value.trim()) {
    if (!fill(page, paste.area.value)) {
      paste.area.focus();
      return { ok: false, message: UNREAD };
    }
  }
  for (const row of rowsOf(page)) {
    const { name, value } = read(row);
    if (name === "" && value === "") row.remove();
  }
  const kept = rowsOf(page);
  const variables = kept.map(read);
  const problems = checkRows(variables);
  for (const row of kept) {
    row.querySelector("[data-env-name]")?.removeAttribute("aria-invalid");
  }
  for (const problem of problems) {
    kept[problem.line - 1]?.querySelector("[data-env-name]")?.setAttribute("aria-invalid", "true");
  }
  const first = problems[0];
  if (first) return { ok: false, message: first.message };
  const warnings = publicSecretWarnings(variables.map((row) => row.name));
  if (warnings.length > 0) {
    return {
      ok: false,
      message: `${warnings.map((item) => item.message).join(" ")} Rename them before creating the app.`,
    };
  }
  return { ok: true, variables };
}

const pageOf = (target: Element | null) => target?.closest<HTMLElement>("[data-new-app]") ?? null;

export function initNewAppVariables(): void {
  document.addEventListener("input", (event) => {
    const target = event.target as Element | null;
    const page = pageOf(target);
    if (page && target?.matches("[data-env-name]")) {
      target.removeAttribute("aria-invalid");
      notes(page, []);
    }
  });

  document.addEventListener("paste", (event) => {
    const target = event.target as Element | null;
    const page = pageOf(target);
    if (!page || !target?.matches("[data-env-name], [data-env-value], [data-app-env-paste-text]"))
      return;
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!looksLikeEnvFile(text)) {
      if (!target.matches("[data-env-value]") || !hasSeveralLines(text)) return;
      event.preventDefault();
      notes(page, [{ text: ONE_LINE_VALUES, tone: "warn" }]);
      return;
    }
    // With something in the paste box already, the paste belongs to it: it is read as a whole.
    if (target instanceof HTMLTextAreaElement && target.value.trim() !== "") return;
    event.preventDefault();
    fill(page, text);
    if (target instanceof HTMLTextAreaElement && target.value === "") {
      page.querySelector<HTMLElement>("[data-app-env-paste-toggle]")?.focus();
    } else if (!target.isConnected) {
      // The rows were drawn again: the keyboard goes on from the last one.
      rowsOf(page).at(-1)?.querySelector<HTMLElement>("[data-env-value]")?.focus();
    }
  });

  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const page = pageOf(target);
    if (!page || !target) return;
    if (target.closest("[data-app-env-add]")) {
      const row = envRow();
      page.querySelector("[data-app-env-rows]")?.append(row);
      row.querySelector<HTMLInputElement>("[data-env-name]")?.focus();
      return;
    }
    const show = target.closest<HTMLElement>("[data-env-show]");
    if (show) {
      const value = show
        .closest("[data-env-row]")
        ?.querySelector<HTMLInputElement>("[data-env-value]");
      const masked = value?.classList.toggle("nz-masked") ?? true;
      show.setAttribute("aria-label", masked ? "Show value" : "Hide value");
      return;
    }
    const remove = target.closest<HTMLElement>("[data-env-remove]");
    if (remove) {
      remove.closest("[data-env-row]")?.remove();
      notes(page, []);
      return;
    }
    if (target.closest("[data-app-env-paste-toggle]")) {
      const paste = pasteBox(page);
      if (!paste) return;
      paste.box.hidden = !paste.box.hidden;
      if (!paste.box.hidden) paste.area.focus();
      return;
    }
    if (target.closest("[data-app-env-paste-apply]")) {
      const paste = pasteBox(page);
      if (!paste?.area.value.trim()) return;
      if (!fill(page, paste.area.value)) paste.area.focus();
    }
  });
}
