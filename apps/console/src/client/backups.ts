import { BACKUP_MESSAGES, restoreIntoWarning } from "@nearzero/shared/browser";
import { apiErrorFrom, unreachableError } from "../lib/api-error.ts";
import {
  backupTitle,
  pillOfRun,
  type RestoreFill,
  restoreFill,
  sizeText,
  testLine,
} from "../lib/backups.ts";
import type { BackupRunView } from "../lib/data/backups.ts";
import { plainLog } from "../lib/log-text.ts";
import { randomId } from "../lib/random-id.ts";
import { calendarTime, fullDate } from "../lib/time.ts";
import {
  asApiError,
  callApi,
  clearErrors,
  formBody,
  refreshPage,
  setBusy,
  showErrors,
} from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { showToast } from "./toasts.ts";

/**
 * A service's backups in the browser (spec 08 8.3, 17, 59.5): the schedule dialog (one or several
 * destinations, presets and cron), Run now and Back up now (they answer at once; the row then
 * follows the run live), each run's log, and the restore steps with their live log. Requests that
 * start a run carry an Idempotency-Key, so a retry never starts a second one.
 */

/** POST with an Idempotency-Key header (the shared callApi has no header option). */
async function startRun<T>(path: string, body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "idempotency-key": randomId(24, "nz"),
      },
      body: JSON.stringify(body),
      credentials: "same-origin",
    });
  } catch {
    throw unreachableError();
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) throw apiErrorFrom(response.status, parsed);
  return parsed as T;
}

function setValue(form: HTMLFormElement, name: string, value: string): void {
  const field = form.querySelector<HTMLInputElement | HTMLSelectElement>(
    `[name="${CSS.escape(name)}"]`,
  );
  if (field) field.value = value;
}

// ---------- Schedules

function scheduleDialog(): HTMLDialogElement | null {
  return document.querySelector<HTMLDialogElement>("#nz-schedule");
}

function cronPresets(form: HTMLFormElement): Record<string, string> {
  try {
    return JSON.parse(form.dataset.cronPresets ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * The preset and the cron field stay in step: picking a preset writes its cron, and a cron typed
 * by hand picks the preset it matches, or Custom. The cron field is always there (and sent).
 */
function syncPreset(form: HTMLFormElement, fromPreset: boolean): void {
  const preset = form.querySelector<HTMLSelectElement>("[data-schedule-preset]");
  const cron = form.querySelector<HTMLInputElement>("[data-schedule-cron]");
  if (!preset || !cron) return;
  const crons = cronPresets(form);
  if (fromPreset && preset.value !== "custom" && crons[preset.value]) {
    cron.value = crons[preset.value] as string;
  }
  if (!fromPreset) {
    const typed = cron.value.trim().replace(/\s+/g, " ");
    const match = Object.entries(crons).find(([, value]) => value === typed);
    preset.value = match ? match[0] : "custom";
  }
  if (fromPreset && preset.value === "custom") cron.focus();
}

function openSchedule(trigger: HTMLElement): void {
  const dialog = scheduleDialog();
  const form = dialog?.querySelector<HTMLFormElement>("[data-schedule-form]");
  if (!dialog || !form) return;
  trigger.closest<HTMLElement>("[popover]")?.hidePopover();
  const edit = trigger.dataset.scheduleOpen === "edit";
  form.reset();
  clearErrors(form);
  if (edit) {
    let values: Record<string, unknown> = {};
    try {
      values = JSON.parse(trigger.dataset.dialogFill ?? "{}") as Record<string, unknown>;
    } catch {
      values = {};
    }
    for (const [name, value] of Object.entries(values)) {
      const field = form.querySelector<HTMLInputElement | HTMLSelectElement>(
        `[name="${CSS.escape(name)}"]`,
      );
      if (!field) continue;
      if (field instanceof HTMLInputElement && field.type === "checkbox")
        field.checked = value === true;
      else field.value = String(value ?? "");
    }
  } else {
    setValue(form, "id", "");
  }
  const serviceId = form.dataset.serviceId ?? "";
  form.dataset.api = edit
    ? "PATCH /backup-schedules/{id}"
    : `POST /services/${serviceId}/backup-schedules`;
  // The answer says how many were added, one for each destination ticked.
  if (edit) form.dataset.apiToast = BACKUP_MESSAGES.scheduleSaved;
  else delete form.dataset.apiToast;
  // A new schedule can be added for several destinations at once; a saved one has its own.
  const several = form.querySelector<HTMLElement>("[data-schedule-several]");
  const one = form.querySelector<HTMLElement>("[data-schedule-one]");
  if (several) several.hidden = edit;
  if (one) one.hidden = several !== null && !edit;
  const title = dialog.querySelector<HTMLElement>(".nz-dialog-title");
  if (title) title.textContent = edit ? "Edit schedule" : "Add schedule";
  const submit = form.querySelector<HTMLElement>("[data-schedule-submit]");
  if (submit) submit.textContent = edit ? "Save schedule" : "Add schedule";
  syncPreset(form, !edit);
  openDialog(dialog, trigger);
}

// ---------- Rows that follow their runs

/** The restore test's line under a schedule's last run (spec 53.2). */
function setTest(run: BackupRunView): void {
  const row = document.querySelector<HTMLElement>(
    `[data-schedule-row="${CSS.escape(run.scheduleId ?? "")}"]`,
  );
  const shown = row?.querySelector<HTMLElement>("[data-test-line]");
  if (!row || !shown) return;
  const line = testLine(run, "just now");
  shown.hidden = false;
  shown.textContent = line.text;
  shown.title = line.detail;
  shown.dataset.status = pillOfRun(run);
  const error = row.querySelector<HTMLElement>("[data-test-error]");
  if (error) {
    error.hidden = !(run.status === "failed" && run.error);
    error.textContent = run.status === "failed" ? (run.error ?? "") : "";
  }
  const log = row.querySelector<HTMLElement>('[data-run-log-of="test"]');
  if (log) {
    log.hidden = false;
    log.dataset.runLog = run.id;
  }
}

/** The row of a backup in the list, made from the page's empty one when it just started (66.9). */
function backupRow(panel: HTMLElement, run: BackupRunView): HTMLElement | null {
  const shown = panel.querySelector<HTMLElement>(`[data-backup-row="${CSS.escape(run.id)}"]`);
  if (shown) return shown;
  // Only a backup going on, or one that just ended: an older one is there after a reload.
  const ended = run.finishedAt ? Date.now() - Date.parse(run.finishedAt) : 0;
  if (run.status === "cancelled" || ended > 60_000) return null;
  const rows = panel.querySelector<HTMLElement>("[data-backups-rows]");
  const blank = panel.querySelector<HTMLTemplateElement>("[data-backup-template]");
  const row = blank?.content.querySelector<HTMLElement>("[data-backup-row]")?.cloneNode(true) as
    | HTMLElement
    | undefined;
  if (!rows || !row) return null;
  row.dataset.backupRow = run.id;
  const menu = row.querySelector<HTMLElement>("[data-menu]");
  if (menu) {
    menu.id = `nz-backup-menu-${run.id}`;
    row.querySelector("[popovertarget]")?.setAttribute("popovertarget", menu.id);
  }
  const source = row.querySelector<HTMLElement>("[data-backup-source]");
  if (source)
    source.textContent =
      (source.dataset.backupSource === "volume" ? run.volume : run.database) ?? "";
  const destination = row.querySelector<HTMLElement>("[data-backup-destination]");
  if (destination) destination.textContent = run.destination.name;
  rows.prepend(row);
  const none = panel.querySelector<HTMLElement>("[data-backups-none]");
  if (none) none.hidden = true;
  const list = panel.querySelector<HTMLElement>("[data-backups-list]");
  if (list) list.hidden = false;
  return row;
}

function setBackup(run: BackupRunView): void {
  const panel = document.querySelector<HTMLElement>("[data-backups-panel]");
  const row = panel ? backupRow(panel, run) : null;
  if (!panel || !row) return;
  if (run.status === "cancelled") {
    row.remove();
    return;
  }
  const now = new Date();
  const zone = panel.dataset.timeZone ?? "UTC";
  const title = backupTitle(run, now, zone);
  const when = row.querySelector<HTMLElement>("[data-backup-when]");
  if (when) {
    const at = new Date(run.startedAt ?? run.createdAt);
    when.textContent = calendarTime(at, now, zone);
    when.title = fullDate(at);
  }
  const state = row.querySelector<HTMLElement>("[data-backup-state]");
  const pill = state?.querySelector<HTMLElement>(".nz-pill");
  if (state && pill) {
    state.hidden = run.status === "succeeded";
    pill.dataset.status = pillOfRun(run);
    pill.textContent = run.statusLabel;
  }
  const size = row.querySelector<HTMLElement>("[data-backup-size]");
  if (size) size.textContent = sizeText(run.file?.sizeBytes) || "—";
  const failure = row.querySelector<HTMLElement>("[data-backup-failure]");
  if (failure) {
    failure.hidden = !(run.status === "failed" && run.error);
    failure.textContent = run.status === "failed" ? (run.error ?? "") : "";
  }
  const log = row.querySelector<HTMLElement>("[data-run-log]");
  if (log) {
    log.dataset.runLog = run.id;
    log.dataset.runLogTitle = title;
  }
  const restore = row.querySelector<HTMLElement>("[data-restore-open]");
  if (restore) {
    const allowed = JSON.parse(panel.dataset.restorable ?? "[]") as string[];
    restore.hidden =
      run.status !== "succeeded" || !run.file || !allowed.includes(run.destination.id ?? "");
    restore.dataset.restoreFill = JSON.stringify(restoreFill(run, title));
    restore.setAttribute("aria-label", `Restore the backup of ${title}`);
  }
}

function setRow(run: BackupRunView): void {
  if (run.operation === "test") {
    setTest(run);
    return;
  }
  if (run.operation !== "backup") return;
  setBackup(run);
  if (!run.scheduleId) return;
  const row = document.querySelector<HTMLElement>(
    `[data-schedule-row="${CSS.escape(run.scheduleId)}"]`,
  );
  const cell = row?.querySelector<HTMLElement>("[data-schedule-last]");
  if (!cell) return;
  // A finished older run never replaces a newer one on the row.
  const shown = cell.dataset.runId ?? "";
  if (shown && shown !== run.id && !run.open && cell.dataset.runOpen === "true") return;
  cell.dataset.runId = run.id;
  cell.dataset.runOpen = String(run.open);
  const pill = cell.querySelector<HTMLElement>("[data-run-pill] .nz-pill");
  if (pill) {
    pill.dataset.status = pillOfRun(run);
    pill.textContent = run.statusLabel;
  }
  const when = cell.querySelector<HTMLElement>("[data-run-when]");
  if (when) {
    when.textContent = run.open
      ? "In progress"
      : run.file?.sizeBytes
        ? `Just now · ${sizeText(run.file.sizeBytes)}`
        : "Just now";
  }
  const error = cell.querySelector<HTMLElement>("[data-run-error]");
  if (error) {
    error.hidden = !(run.status === "failed" && run.error);
    error.textContent = run.status === "failed" ? (run.error ?? "") : "";
  }
  for (const link of row?.querySelectorAll<HTMLElement>("[data-run-log]:not([data-run-log-of])") ??
    [])
    link.dataset.runLog = run.id;
  // A schedule that has run has something to test.
  const test = row?.querySelector<HTMLElement>("[data-backup-test]");
  if (test) test.hidden = false;
}

let rowEvents: EventSource | null = null;

function followRows(): void {
  rowEvents?.close();
  rowEvents = null;
  const panel = document.querySelector<HTMLElement>("[data-backups-panel][data-live]");
  const serviceId = panel?.dataset.serviceId;
  if (!serviceId || typeof EventSource === "undefined") return;
  rowEvents = new EventSource(
    `/api/v1/services/${encodeURIComponent(serviceId)}/backup-runs/events`,
  );
  rowEvents.addEventListener("run", (event) => {
    try {
      const { run } = JSON.parse((event as MessageEvent).data) as { run: BackupRunView };
      setRow(run);
    } catch {
      // A malformed event changes nothing.
    }
  });
}

async function runNow(button: HTMLElement, what: "run" | "test"): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return;
  button.closest<HTMLElement>("[popover]")?.hidePopover();
  const id = button.dataset[what === "run" ? "backupRun" : "backupTest"] ?? "";
  button.setAttribute("aria-disabled", "true");
  try {
    const answer = await startRun<{ run: BackupRunView; message: string }>(
      `/backup-schedules/${encodeURIComponent(id)}/${what}`,
      {},
    );
    setRow(answer.run);
    showToast(answer.message, { tone: "success" });
  } catch (error) {
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

function openBackUpNow(trigger: HTMLElement): void {
  const dialog = document.querySelector<HTMLDialogElement>("#nz-backup-now");
  const form = dialog?.querySelector<HTMLFormElement>("[data-backup-now-form]");
  if (!dialog || !form) return;
  form.reset();
  clearErrors(form);
  setBusy(form, false);
  openDialog(dialog, trigger);
}

/** Back up now, without a schedule (spec 59.5): starts it, then shows it in its list. */
async function backUpNow(form: HTMLFormElement): Promise<void> {
  if (form.hasAttribute("data-busy")) return;
  setBusy(form, true);
  clearErrors(form);
  try {
    const answer = await startRun<{ run: BackupRunView; message: string }>(
      `/services/${encodeURIComponent(form.dataset.serviceId ?? "")}/backup-now`,
      formBody(form),
    );
    showToast(answer.message, { tone: "success" });
    form.closest("dialog")?.close();
    await refreshPage();
  } catch (error) {
    showErrors(form, asApiError(error));
  } finally {
    setBusy(form, false);
  }
}

// ---------- Live logs

interface LogTarget {
  text: HTMLElement;
  state: HTMLElement;
  onEnd?: (run: BackupRunView) => void;
}

let logEvents: EventSource | null = null;

function followLog(runId: string, target: LogTarget): void {
  logEvents?.close();
  target.text.textContent = "";
  target.state.textContent = "Loading the log…";
  const events = new EventSource(`/api/v1/backup-runs/${encodeURIComponent(runId)}/events`);
  logEvents = events;
  const append = (text: string) => {
    const atEnd = target.text.scrollTop + target.text.clientHeight >= target.text.scrollHeight - 8;
    // Plain text: terminal codes and progress redraws out (spec 32.32).
    target.text.append(document.createTextNode(plainLog(text)));
    if (atEnd) target.text.scrollTop = target.text.scrollHeight;
  };
  events.addEventListener("log", (event) => {
    try {
      append((JSON.parse((event as MessageEvent).data) as { text: string }).text);
    } catch {
      // Skipped.
    }
  });
  const status = (event: Event) => {
    try {
      const { run } = JSON.parse((event as MessageEvent).data) as { run: BackupRunView };
      target.state.textContent = run.statusLabel;
      target.state.dataset.status = pillOfRun(run);
      if (event.type === "end") {
        events.close();
        if (run.error) target.state.textContent = `${run.statusLabel}: ${run.error}`;
        target.onEnd?.(run);
      }
    } catch {
      // Skipped.
    }
  };
  events.addEventListener("status", status);
  events.addEventListener("end", status);
  events.addEventListener("open", () => {
    if (target.state.textContent === "Loading the log…") target.state.textContent = "";
  });
}

function openRunLog(trigger: HTMLElement): void {
  trigger.closest<HTMLElement>("[popover]")?.hidePopover();
  const runId = trigger.dataset.runLog ?? "";
  const dialog = document.querySelector<HTMLDialogElement>("#nz-run-log");
  const text = dialog?.querySelector<HTMLElement>("[data-run-log-text]");
  const state = dialog?.querySelector<HTMLElement>("[data-run-log-state]");
  if (!dialog || !text || !state) return;
  if (!runId) {
    text.textContent = "";
    state.textContent = "This schedule hasn't run yet.";
    openDialog(dialog, trigger);
    return;
  }
  const title = dialog.querySelector<HTMLElement>(".nz-dialog-title");
  if (title)
    title.textContent = trigger.dataset.runLogTitle
      ? `Run log · ${trigger.dataset.runLogTitle}`
      : "Run log";
  followLog(runId, { text, state });
  openDialog(dialog, trigger);
}

// ---------- Restore

function restoreRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-restore]");
}

function restoreStep(root: HTMLElement, step: "find" | "files" | "confirm" | "progress"): void {
  const files = root.querySelector<HTMLElement>("[data-restore-files]");
  const confirm = root.querySelector<HTMLElement>("[data-restore-confirm]");
  const progress = root.querySelector<HTMLElement>("[data-restore-progress]");
  const find = root.querySelector<HTMLFormElement>("[data-restore-find]");
  if (find) find.hidden = step === "confirm" || step === "progress";
  if (files) files.hidden = step !== "files";
  if (confirm) confirm.hidden = step !== "confirm";
  if (progress) progress.hidden = step !== "progress";
}

/**
 * Opens Restore. From a row (R3-46) it starts on that backup's destination, folder and database or
 * volume, and lists what is there at once; from the header, on the first destination and schedule.
 */
function openRestore(trigger: HTMLElement): void {
  const dialog = document.querySelector<HTMLDialogElement>("#nz-restore");
  const root = restoreRoot();
  if (!dialog || !root) return;
  logEvents?.close();
  restoreStep(root, "find");
  const list = root.querySelector<HTMLElement>("[data-restore-list]");
  for (const item of list?.querySelectorAll(".nz-choice") ?? []) item.remove();
  // Back to the first choice, its offered name, and nothing confirmed.
  root.querySelector<HTMLFormElement>("form[data-restore-confirm]")?.reset();
  const go = root.querySelector<HTMLButtonElement>("[data-restore-go]");
  if (go) go.disabled = true;
  const open = root.querySelector<HTMLElement>("[data-restore-open-new]");
  if (open) open.hidden = true;
  showRestoreWhere(root);
  let fill: Partial<RestoreFill> = {};
  try {
    fill = trigger.dataset.restoreFill
      ? (JSON.parse(trigger.dataset.restoreFill) as Partial<RestoreFill>)
      : {};
  } catch {
    fill = {};
  }
  const find = root.querySelector<HTMLFormElement>("[data-restore-find]");
  if (find) {
    // The header's Restore starts from what the page rendered.
    if (!trigger.dataset.restoreFill) find.reset();
    const destination = find.querySelector<HTMLSelectElement>('[name="destinationId"]');
    if (destination && fill.destinationId) destination.value = fill.destinationId;
    const folder = find.querySelector<HTMLInputElement>('[name="folder"]');
    if (folder && fill.folder !== undefined) folder.value = fill.folder;
    const volume = find.querySelector<HTMLSelectElement>('[name="volume"]');
    if (volume && fill.volume) volume.value = fill.volume;
  }
  root.dataset.fillDatabase = fill.database ?? "";
  root.dataset.fillKey = fill.key ?? "";
  search += 1;
  readyToFind(root.querySelector<HTMLElement>("[data-restore-find-button]"));
  trigger.closest<HTMLElement>("[popover]")?.hidePopover();
  // One backup's own Restore: which one is settled, so it asks only where it goes (66.9).
  if (fill.key && fill.destinationId) {
    list?.append(
      fileChoice({
        key: fill.key,
        name: fill.key.slice(fill.key.lastIndexOf("/") + 1),
        title: fill.title ?? "",
        database: fill.database ?? "",
        checked: true,
      }),
    );
    root.dataset.destinationId = fill.destinationId;
    root.dataset.volume = fill.volume ?? "";
    chooseBackup(root, false);
    openDialog(dialog, trigger);
    return;
  }
  openDialog(dialog, trigger);
  if (find && fill.destinationId) void findBackups(find);
}

/** One backup in the list to choose from; `title` is its size and when it was made. */
function fileChoice(file: {
  key: string;
  name: string;
  title: string;
  database: string;
  checked: boolean;
}): HTMLElement {
  const label = document.createElement("label");
  label.className = "nz-choice";
  const input = document.createElement("input");
  input.type = "radio";
  input.name = "restoreKey";
  input.value = file.key;
  input.dataset.name = file.name;
  input.dataset.title = file.title;
  input.dataset.database = file.database;
  input.checked = file.checked;
  const text = document.createElement("span");
  const name = document.createElement("span");
  name.className = "font-medium nz-code";
  name.textContent = file.name;
  const meta = document.createElement("span");
  meta.className = "nz-dim";
  meta.textContent = file.title;
  text.append(name, meta);
  label.append(input, text);
  return label;
}

/** Asks where the chosen backup goes. */
function chooseBackup(root: HTMLElement, focus = true): void {
  const chosen = chosenKey(root);
  if (!chosen) return;
  const title = root.querySelector<HTMLElement>("[data-restore-title]");
  if (title) title.textContent = chosen.dataset.title || "The backup";
  const name = root.querySelector<HTMLElement>("[data-restore-chosen]");
  if (name) name.textContent = chosen.value;
  // The database the file was dumped from, or the schedule's, or the service's own.
  const database = root.querySelector<HTMLInputElement>("[data-restore-database]");
  if (database) {
    const source =
      chosen.dataset.database || root.dataset.fillDatabase || root.dataset.defaultDatabase || "";
    database.value = source;
    database.placeholder = source || "every database in the backup";
    showRestoreTarget(root);
  }
  showRestoreWhere(root);
  restoreStep(root, "confirm");
  if (!focus) return;
  (
    root.querySelector<HTMLInputElement>("[data-restore-where]:checked") ??
    root.querySelector<HTMLInputElement>("#nz-restore-confirm")
  )?.focus();
}

/** Whether the backup goes into a new database (spec 53.4) rather than over this one. */
function intoNew(root: HTMLElement): boolean {
  return root.querySelector<HTMLInputElement>("[data-restore-where]:checked")?.value === "new";
}

/** Shows what the chosen way asks for: the new database's name, or the confirmation. */
function showRestoreWhere(root: HTMLElement): void {
  const isNew = intoNew(root);
  const show = (selector: string, shown: boolean) => {
    const part = root.querySelector<HTMLElement>(selector);
    if (part) part.hidden = !shown;
  };
  show("[data-restore-new]", isNew);
  show("[data-restore-go-new]", isNew);
  show("[data-restore-over]", !isNew);
  show("[data-restore-go]", !isNew);
}

/** Names the database the restore goes into in the confirm step (R3-45). */
function showRestoreTarget(root: HTMLElement): void {
  const input = root.querySelector<HTMLInputElement>("[data-restore-database]");
  if (!input) return;
  const name = input.value.trim() || input.placeholder;
  const warning = root.querySelector<HTMLElement>("[data-restore-warning]");
  if (warning) warning.textContent = restoreIntoWarning(name);
}

function readyToFind(button: HTMLElement | null): void {
  if (!button) return;
  button.removeAttribute("aria-disabled");
  button.textContent = "Find backups";
}

/** Counts the searches: an answer to an earlier one never replaces what is looked at now. */
let search = 0;

async function findBackups(form: HTMLFormElement): Promise<void> {
  const root = restoreRoot();
  if (!root) return;
  search += 1;
  const mine = search;
  const serviceId = root.dataset.serviceId ?? "";
  const data = new FormData(form);
  const query = new URLSearchParams();
  for (const key of ["destinationId", "folder", "volume"]) {
    const value = data.get(key);
    if (typeof value === "string" && value.trim() !== "") query.set(key, value.trim());
  }
  const button = form.querySelector<HTMLElement>("[data-restore-find-button]");
  button?.setAttribute("aria-disabled", "true");
  if (button) button.textContent = "Finding backups…";
  clearErrors(form);
  try {
    const answer = await callApi<{
      prefix: string;
      files: {
        key: string;
        name: string;
        sizeBytes: number;
        modifiedAt: string;
        database: string | null;
      }[];
    }>("GET", `/services/${encodeURIComponent(serviceId)}/backup-files?${query.toString()}`);
    if (mine !== search) return;
    const list = root.querySelector<HTMLElement>("[data-restore-list]");
    const empty = root.querySelector<HTMLElement>("[data-restore-empty]");
    const next = root.querySelector<HTMLButtonElement>("[data-restore-next]");
    for (const item of list?.querySelectorAll(".nz-choice") ?? []) item.remove();
    const now = new Date();
    const zone =
      document.querySelector<HTMLElement>("[data-backups-panel]")?.dataset.timeZone ?? "UTC";
    // The backup Restore was pressed on, or the newest.
    const wanted = answer.files.some((file) => file.key === root.dataset.fillKey)
      ? root.dataset.fillKey
      : answer.files[0]?.key;
    for (const file of answer.files) {
      list?.append(
        fileChoice({
          key: file.key,
          name: file.name,
          title: `${calendarTime(new Date(file.modifiedAt), now, zone)} · ${sizeText(file.sizeBytes)}`,
          database: file.database ?? "",
          checked: file.key === wanted,
        }),
      );
    }
    if (empty) empty.hidden = answer.files.length > 0;
    if (next) next.disabled = answer.files.length === 0;
    restoreStep(root, "files");
    root.dataset.destinationId = String(data.get("destinationId") ?? "");
    root.dataset.volume = String(data.get("volume") ?? "");
  } catch (error) {
    if (mine === search) showErrors(form, asApiError(error));
  } finally {
    if (mine === search) readyToFind(button);
  }
}

function chosenKey(root: HTMLElement): HTMLInputElement | null {
  return root.querySelector<HTMLInputElement>('input[name="restoreKey"]:checked');
}

async function startRestore(form: HTMLFormElement): Promise<void> {
  const root = restoreRoot();
  const chosen = root ? chosenKey(root) : null;
  if (!root || !chosen) return;
  const confirm = form.querySelector<HTMLInputElement>('[name="confirm"]');
  const database = form.querySelector<HTMLInputElement>("[data-restore-database]");
  const isNew = intoNew(root);
  const name = form.querySelector<HTMLInputElement>('[name="newName"]');
  const go = form.querySelector<HTMLButtonElement>(
    isNew ? "[data-restore-go-new]" : "[data-restore-go]",
  );
  if (go?.disabled) return;
  if (go) go.disabled = true;
  clearErrors(form);
  try {
    const answer = await startRun<{
      run: BackupRunView;
      message: string;
      newService?: { id: string; name: string };
    }>(`/services/${encodeURIComponent(root.dataset.serviceId ?? "")}/restores`, {
      destinationId: root.dataset.destinationId,
      key: chosen.value,
      ...(isNew
        ? { newName: name?.value ?? "" }
        : {
            confirm: confirm?.value ?? "",
            ...(root.dataset.volume ? { volume: root.dataset.volume } : {}),
            ...(database?.value.trim() ? { database: database.value.trim() } : {}),
          }),
    });
    if (go && isNew) go.disabled = false;
    restoreStep(root, "progress");
    const open = root.querySelector<HTMLAnchorElement>("[data-restore-open-new]");
    if (open && answer.newService) {
      open.href = (root.dataset.newServicePath ?? "").replace(
        "__new__",
        encodeURIComponent(answer.newService.id),
      );
      open.hidden = false;
    }
    const text = root.querySelector<HTMLElement>("[data-restore-log]");
    const state = root.querySelector<HTMLElement>("[data-restore-state]");
    if (text && state) {
      followLog(answer.run.id, {
        text,
        state,
        onEnd: (run) => {
          showToast(
            run.status === "succeeded"
              ? "Restored"
              : `Restore failed${run.error ? `: ${run.error}` : ""}`,
            {
              tone: run.status === "succeeded" ? "success" : "error",
            },
          );
        },
      });
    }
  } catch (error) {
    showErrors(form, asApiError(error));
    if (go) go.disabled = false;
  }
}

export function initBackups(): void {
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const now = target?.closest<HTMLElement>("[data-backup-now-open]");
    if (now) {
      event.preventDefault();
      openBackUpNow(now);
      return;
    }
    const schedule = target?.closest<HTMLElement>("[data-schedule-open]");
    if (schedule) {
      event.preventDefault();
      if (schedule.hasAttribute("disabled")) return;
      openSchedule(schedule);
      return;
    }
    const run = target?.closest<HTMLElement>("[data-backup-run]");
    if (run) {
      event.preventDefault();
      void runNow(run, "run");
      return;
    }
    const check = target?.closest<HTMLElement>("[data-backup-test]");
    if (check) {
      event.preventDefault();
      void runNow(check, "test");
      return;
    }
    const log = target?.closest<HTMLElement>("[data-run-log]");
    if (log) {
      event.preventDefault();
      openRunLog(log);
      return;
    }
    const restore = target?.closest<HTMLElement>("[data-restore-open]");
    if (restore) {
      event.preventDefault();
      openRestore(restore);
      return;
    }
    const next = target?.closest<HTMLElement>("[data-restore-next]");
    if (next) {
      event.preventDefault();
      const root = restoreRoot();
      const chosen = root ? chosenKey(root) : null;
      if (!root || !chosen) return;
      // One of the backups shown is chosen: a search still under way doesn't lead back to them.
      search += 1;
      readyToFind(root.querySelector<HTMLElement>("[data-restore-find-button]"));
      chooseBackup(root);
      return;
    }
    const back = target?.closest<HTMLElement>("[data-restore-back]");
    if (back) {
      event.preventDefault();
      const root = restoreRoot();
      const find = root?.querySelector<HTMLFormElement>("[data-restore-find]");
      if (!root || !find) return;
      restoreStep(root, "files");
      // Opened from one backup, the others weren't looked for yet.
      if (root.querySelectorAll('[name="restoreKey"]').length < 2) void findBackups(find);
    }
  });

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.name === "destinationIds") {
      const form = target.closest<HTMLFormElement>("[data-schedule-form]");
      if (form) clearErrors(form);
    }
    if (target instanceof HTMLInputElement && target.matches("[data-restore-where]")) {
      const root = restoreRoot();
      if (root) showRestoreWhere(root);
    }
    if (target instanceof HTMLSelectElement && target.matches("[data-schedule-preset]")) {
      const form = target.closest<HTMLFormElement>("[data-schedule-form]");
      if (form) syncPreset(form, true);
    }
  });

  document.addEventListener("input", (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.matches("[data-schedule-cron]")) {
      const form = target.closest<HTMLFormElement>("[data-schedule-form]");
      if (form) syncPreset(form, false);
      return;
    }
    if (target instanceof HTMLInputElement && target.matches("[data-restore-database]")) {
      const root = restoreRoot();
      if (root) showRestoreTarget(root);
      return;
    }
    if (!(target instanceof HTMLInputElement) || target.id !== "nz-restore-confirm") return;
    const root = restoreRoot();
    const go = root?.querySelector<HTMLButtonElement>("[data-restore-go]");
    if (go) go.disabled = target.value.trim() !== (root?.dataset.serviceName ?? "");
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.matches("[data-restore-find]")) {
      event.preventDefault();
      void findBackups(form);
    } else if (form.matches("[data-restore-confirm]")) {
      event.preventDefault();
      void startRestore(form);
    } else if (form.matches("[data-backup-now-form]")) {
      event.preventDefault();
      void backUpNow(form);
    }
  });

  // The rows follow runs while the Backups panel is on the page.
  document.addEventListener("astro:page-load", followRows);
  document.addEventListener("astro:before-swap", () => {
    rowEvents?.close();
    rowEvents = null;
    logEvents?.close();
    logEvents = null;
  });
  if (!document.querySelector('meta[name="astro-view-transitions-enabled"]')) followRows();

  // A restore that finished refreshes the panel when its dialog closes.
  document.addEventListener(
    "close",
    (event) => {
      const dialog = event.target;
      if (!(dialog instanceof HTMLDialogElement)) return;
      if (dialog.id === "nz-run-log") logEvents?.close();
      if (dialog.id === "nz-restore") {
        const progress = dialog.querySelector<HTMLElement>("[data-restore-progress]");
        logEvents?.close();
        if (progress && !progress.hidden) void refreshPage();
      }
    },
    true,
  );
}
