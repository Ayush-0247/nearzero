import {
  type BackupProvider,
  DESTINATION_MESSAGES,
  isS3Provider,
  PROVIDER_PRESETS,
} from "@nearzero/shared/browser";
import {
  type DestinationValues,
  destinationBody,
  regionMissing,
  type ShownFields,
  serverName,
  shownFields,
  tidyEndpoint,
} from "../lib/destination-form.ts";
import { asApiError, callApi, clearErrors, sendForm, setBusy, showErrors } from "./api.ts";
import { openDialog } from "./dialogs.ts";
import { validateForm } from "./forms.ts";
import { showToast } from "./toasts.ts";

/**
 * Backup destinations in the browser (spec 17.1, 59): the dialog that adds or edits one, asking
 * only what the chosen place needs, "Is this your server?" for SFTP, Test connection on the typed
 * values, and Test on the rows of Settings → Backups. lib/destination-form.ts holds the rules.
 */

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** What the page knows about a destination being edited (its Edit button's data-dialog-fill). */
interface SavedDestination {
  id: string;
  name: string;
  provider: BackupProvider;
  endpoint?: string;
  bucket?: string;
  region?: string;
  account?: string;
  container?: string;
  host?: string;
  port?: string;
  user?: string;
  folder?: string;
  signIn?: "password" | "key";
  hostKey?: { type: string; fingerprint: string };
}

interface HostKeyAnswer {
  hostKey: string;
  view: { type: string; fingerprint: string };
  server: string;
}

/** What the open dialog is about: the destination being edited, and the server key that was checked. */
interface Open {
  saved: SavedDestination | null;
  /** The key the person said yes to, and the server it is for. */
  checked: { server: string; answer: HostKeyAnswer } | null;
  /** What goes on once they say yes. */
  next: "test" | "save" | null;
}

const NOTHING: Open = { saved: null, checked: null, next: null };
let open: Open = { ...NOTHING };

const field = (form: HTMLFormElement, name: string) =>
  form.querySelector<Field>(`[name="${CSS.escape(name)}"]`);

function setValue(form: HTMLFormElement, name: string, value: string): void {
  const found = field(form, name);
  if (found) found.value = value;
}

const typedIn = (form: HTMLFormElement, name: string) => field(form, name)?.value ?? "";

const wrapOf = (form: HTMLFormElement, name: string) =>
  field(form, name)?.closest<HTMLElement>("[data-field]") ?? null;

function providerOf(form: HTMLFormElement): BackupProvider {
  return typedIn(form, "provider") as BackupProvider;
}

function signInOf(form: HTMLFormElement): "password" | "key" {
  const chosen = form.querySelector<HTMLInputElement>("[data-destination-sign-in]:checked");
  return chosen?.value === "key" ? "key" : "password";
}

/** The saved S3 place, while its provider is still the one picked. */
function savedPlace(form: HTMLFormElement): { endpoint: string; region: string } | undefined {
  const saved = open.saved;
  if (!saved || saved.provider !== providerOf(form)) return undefined;
  return { endpoint: saved.endpoint ?? "", region: saved.region ?? "auto" };
}

const shownOf = (form: HTMLFormElement): ShownFields =>
  shownFields(providerOf(form), savedPlace(form));

/** The ⓘ beside a field's label: its text, or no ⓘ where there is nothing to say. */
function setHint(form: HTMLFormElement, name: string, text: string | undefined): void {
  const input = field(form, name);
  const bubble = input && document.getElementById(`${input.id}-hint`);
  const tip = bubble?.closest<HTMLElement>("[data-infotip]");
  if (!bubble || !tip) return;
  bubble.textContent = text ?? "";
  tip.hidden = !text;
}

function setRequired(input: Field | null, message: string | null): void {
  if (!input) return;
  if (message) input.dataset.required = message;
  else delete input.dataset.required;
}

/** A secret field: asked for, or blank to keep the saved one (spec 17.1). */
function keepsSaved(name: string): boolean {
  const saved = open.saved;
  if (!saved) return false;
  if (name === "password" || name === "privateKey") {
    return (saved.signIn === "key") === (name === "privateKey");
  }
  return true;
}

function drawSecrets(form: HTMLFormElement): void {
  for (const input of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "[data-destination-key]",
  )) {
    input.dataset.ask ??= input.dataset.required ?? "";
    input.dataset.sample ??= input.placeholder;
    const keeps = keepsSaved(input.name);
    setRequired(input, keeps ? null : input.dataset.ask);
    input.placeholder = keeps ? DESTINATION_MESSAGES.keysSaved : input.dataset.sample || " ";
  }
}

/** Only the fields the chosen place needs, with its own examples and directions. */
function drawFields(form: HTMLFormElement): void {
  const provider = providerOf(form);
  const preset = PROVIDER_PRESETS[provider];
  if (!preset) return;
  const shown = shownOf(form);
  for (const part of form.querySelectorAll<HTMLElement>("[data-destination-kind]")) {
    part.hidden = part.dataset.destinationKind !== shown.kind;
  }
  const endpoint = wrapOf(form, "endpoint");
  if (endpoint) endpoint.hidden = !shown.endpoint;
  const region = wrapOf(form, "region");
  if (region) region.hidden = !shown.region;
  if (shown.kind === "s3") {
    const input = field(form, "endpoint");
    if (input instanceof HTMLInputElement) input.placeholder = preset.endpoint;
    const area = field(form, "region");
    if (area instanceof HTMLInputElement) area.placeholder = preset.region;
    setRequired(area, preset.endpointOf ? regionMissing(provider, "") : null);
    setHint(form, "endpoint", preset.endpointHint);
    setHint(form, "accessKeyId", preset.keysHint);
  }
  const by = signInOf(form);
  for (const part of form.querySelectorAll<HTMLElement>("[data-destination-by]")) {
    part.hidden = part.dataset.destinationBy !== by;
  }
  drawSecrets(form);
  drawServerKey(form);
}

function setCheck(form: HTMLFormElement, text: string, ok?: boolean): void {
  const line = form.querySelector<HTMLElement>("[data-destination-check]");
  if (!line) return;
  line.hidden = text === "";
  line.textContent = text;
  if (ok === undefined) line.removeAttribute("data-ok");
  else line.dataset.ok = String(ok);
}

/** Picking a place shows its fields; a name nobody typed follows the place's own. */
function providerChanged(form: HTMLFormElement): void {
  const provider = providerOf(form);
  const preset = PROVIDER_PRESETS[provider];
  if (!preset) return;
  clearErrors(form);
  setCheck(form, "");
  const labels = Object.values(PROVIDER_PRESETS).map((item) => item.label);
  const name = typedIn(form, "name").trim();
  if (name === "" || labels.includes(name)) setValue(form, "name", preset.label);
  const saved = savedPlace(form);
  if (saved) {
    setValue(form, "endpoint", saved.endpoint);
    setValue(form, "region", saved.region);
  } else {
    // Another provider's address and region are never right for this one.
    setValue(form, "endpoint", "");
    setValue(form, "region", preset.endpointOf || preset.hides ? "" : preset.region);
  }
  drawFields(form);
}

// ---------- "Is this your server?" (spec 59.4)

const typedServer = (form: HTMLFormElement) =>
  serverName(typedIn(form, "host"), typedIn(form, "port"));

function savedServer(): string | null {
  const saved = open.saved;
  return saved?.host ? serverName(saved.host, saved.port ?? "22") : null;
}

/** The key that goes with the typed address: checked just now, or saved with it before. */
function knownKey(form: HTMLFormElement): { type: string; fingerprint: string } | null {
  const server = typedServer(form);
  if (open.checked?.server === server) return open.checked.answer.view;
  return savedServer() === server ? (open.saved?.hostKey ?? null) : null;
}

function drawServerKey(form: HTMLFormElement): void {
  const known = providerOf(form) === "sftp" ? knownKey(form) : null;
  const row = form.querySelector<HTMLElement>("[data-destination-known]");
  const text = form.querySelector<HTMLElement>("[data-destination-known-key]");
  if (row) row.hidden = known === null;
  if (text) text.textContent = known ? `${known.type} ${known.fingerprint}` : "";
  const checked = open.checked?.server === typedServer(form) ? open.checked.answer.hostKey : "";
  setValue(form, "hostKey", checked);
}

function showStep(form: HTMLFormElement, step: "fields" | "key"): void {
  const fields = form.querySelector<HTMLElement>("[data-destination-fields]");
  const key = form.querySelector<HTMLElement>("[data-destination-key-step]");
  if (fields) fields.hidden = step !== "fields";
  if (key) key.hidden = step !== "key";
}

/** The answer waiting for the person's yes, and the opening of the dialog that asks a server now. */
let asked: { server: string; answer: HostKeyAnswer } | null = null;
let asking: Open | null = null;

/** The buttons that wait while a server is asked. */
function holdButtons(form: HTMLFormElement, hold: boolean): void {
  for (const button of form.querySelectorAll<HTMLElement>(
    "[data-destination-check-run], [data-destination-submit], [data-destination-read-key]",
  )) {
    if (hold) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
  }
}

/** Reads the server's own key and shows it. Nothing but the address goes there. */
async function askServerKey(form: HTMLFormElement, next: Open["next"]): Promise<void> {
  if (asking === open) return;
  const mine = open;
  asking = mine;
  const server = typedServer(form);
  holdButtons(form, true);
  setCheck(form, "Asking the server for its key…");
  try {
    const answer = await callApi<HostKeyAnswer>("POST", "/backup-destinations/host-key", {
      host: typedIn(form, "host").trim(),
      port: typedIn(form, "port").trim() || "22",
    });
    // The dialog was closed, or the address changed, while the server was answering.
    if (open !== mine) return;
    setCheck(form, "");
    if (typedServer(form) !== server) return;
    asked = { server, answer };
    open.next = next;
    const set = (name: string, text: string) => {
      const part = form.querySelector<HTMLElement>(`[data-destination-key-${name}]`);
      if (part) part.textContent = text;
    };
    set("server", server);
    set("shown", `${answer.view.type} ${answer.view.fingerprint}`);
    for (const line of form.querySelectorAll<HTMLElement>("[data-destination-key-command]")) {
      line.hidden = line.dataset.destinationKeyCommand !== answer.view.type;
    }
    const before = savedServer() === server ? open.saved?.hostKey : null;
    const changed = form.querySelector<HTMLElement>("[data-destination-key-changed]");
    if (changed) changed.hidden = !before || before.fingerprint === answer.view.fingerprint;
    showStep(form, "key");
    form.querySelector<HTMLElement>("[data-destination-key-title]")?.focus();
  } catch (error) {
    if (open !== mine) return;
    setCheck(form, "");
    showErrors(form, asApiError(error));
  } finally {
    // Another destination may be in the dialog by now, asking a server of its own.
    if (asking === mine) {
      asking = null;
      holdButtons(form, false);
    }
  }
}

function answerServerKey(form: HTMLFormElement, yes: boolean): void {
  const next = open.next;
  open.next = null;
  if (yes && asked) open.checked = asked;
  asked = null;
  showStep(form, "fields");
  drawServerKey(form);
  if (!yes) {
    field(form, "host")?.focus();
    return;
  }
  if (next === "test") void testTyped(form);
  else if (next === "save") form.requestSubmit();
}

// ---------- Test and save

function bodyOf(form: HTMLFormElement): Record<string, unknown> {
  const names = [
    ...["endpoint", "bucket", "region", "accessKeyId", "secretAccessKey"],
    ...["account", "container", "accountKey"],
    ...["host", "port", "user", "folder", "password", "privateKey", "hostKey"],
  ] as (keyof DestinationValues)[];
  const values: DestinationValues = { signIn: signInOf(form) };
  for (const name of names) values[name] = typedIn(form, name);
  return destinationBody(providerOf(form), values, shownOf(form));
}

/** An address pasted with its bucket on the end, as Cloudflare shows it, fills both fields. */
function tidyAddress(form: HTMLFormElement): void {
  const provider = providerOf(form);
  if (!isS3Provider(provider) || !shownOf(form).endpoint) return;
  const tidy = tidyEndpoint(provider, typedIn(form, "endpoint"), typedIn(form, "bucket"));
  setValue(form, "endpoint", tidy.endpoint);
  setValue(form, "bucket", tidy.bucket);
}

/** Checks what is typed before anything is sent, and says whether it can be. */
function ready(form: HTMLFormElement): boolean {
  const provider = providerOf(form);
  tidyAddress(form);
  if (!validateForm(form)) return false;
  const shown = shownOf(form);
  const missing = shown.endpoint ? null : regionMissing(provider, typedIn(form, "region"));
  if (shown.kind !== "s3" || !missing) return true;
  const slot = wrapOf(form, "region")?.querySelector<HTMLElement>("[data-field-error]");
  const region = field(form, "region");
  region?.setAttribute("aria-invalid", "true");
  if (slot) {
    slot.textContent = missing;
    slot.hidden = false;
  }
  region?.focus();
  return false;
}

const needsServerKey = (form: HTMLFormElement) =>
  providerOf(form) === "sftp" && knownKey(form) === null;

interface TestAnswer {
  ok: boolean;
  message: string;
  detail: string | null;
  server: string;
}

const testText = (answer: TestAnswer) =>
  answer.ok
    ? `${answer.message} (from ${answer.server})`
    : `${answer.message}${answer.detail ? ` ${answer.detail}` : ""}`;

/**
 * Test connection in the dialog (spec 17.1): the typed values, before saving; on edit blank keys
 * use the saved ones (POST /backup-destinations/test). Nothing is saved.
 */
async function testTyped(form: HTMLFormElement): Promise<void> {
  const button = form.querySelector<HTMLElement>("[data-destination-check-run]");
  if (!button || button.getAttribute("aria-disabled") === "true") return;
  clearErrors(form);
  setCheck(form, "");
  if (!ready(form)) return;
  if (needsServerKey(form)) {
    await askServerKey(form, "test");
    return;
  }
  const mine = open;
  button.setAttribute("aria-disabled", "true");
  setCheck(form, "Testing the connection…");
  try {
    const answer = await callApi<TestAnswer>("POST", "/backup-destinations/test", {
      ...(open.saved ? { destinationId: open.saved.id } : {}),
      ...bodyOf(form),
    });
    if (open === mine) setCheck(form, testText(answer), answer.ok);
  } catch (error) {
    if (open !== mine) return;
    setCheck(form, "");
    showErrors(form, asApiError(error));
  } finally {
    // Another destination may be in the dialog by now, with a test of its own.
    if (open === mine) button.removeAttribute("aria-disabled");
  }
}

async function save(form: HTMLFormElement): Promise<void> {
  if (asking === open || form.hasAttribute("data-busy")) return;
  // forms.ts dimmed the button for a request; none has started yet.
  setBusy(form, false);
  clearErrors(form);
  if (!ready(form)) return;
  if (needsServerKey(form)) {
    await askServerKey(form, "save");
    return;
  }
  setCheck(form, "");
  await sendForm(form, { name: typedIn(form, "name").trim(), ...bodyOf(form) });
}

/** Test on a destination's row in Settings → Backups. */
async function testSaved(button: HTMLElement): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") return;
  const id = button.dataset.destinationTest ?? "";
  const result = document.querySelector<HTMLElement>(
    `[data-destination-result="${CSS.escape(id)}"]`,
  );
  button.setAttribute("aria-disabled", "true");
  if (result) {
    result.hidden = false;
    delete result.dataset.ok;
    result.textContent = "Testing the connection…";
  }
  try {
    const answer = await callApi<TestAnswer>(
      "POST",
      `/backup-destinations/${encodeURIComponent(id)}/test`,
      {},
    );
    if (result) {
      result.hidden = false;
      result.dataset.ok = String(answer.ok);
      result.textContent = testText(answer);
    }
    showToast(answer.message, { tone: answer.ok ? "success" : "error" });
  } catch (error) {
    if (result) result.hidden = true;
    showToast(asApiError(error).message, { tone: "error" });
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

function savedOf(trigger: HTMLElement): SavedDestination | null {
  if (trigger.dataset.destinationOpen !== "edit") return null;
  try {
    return JSON.parse(trigger.dataset.dialogFill ?? "") as SavedDestination;
  } catch {
    return null;
  }
}

function openDestination(trigger: HTMLElement): void {
  const dialog = document.querySelector<HTMLDialogElement>("#nz-destination");
  const form = dialog?.querySelector<HTMLFormElement>("[data-destination-form]");
  if (!dialog || !form) return;
  const saved = savedOf(trigger);
  open = { saved, checked: null, next: null };
  asked = null;
  form.reset();
  clearErrors(form);
  setCheck(form, "");
  showStep(form, "fields");
  asking = null;
  holdButtons(form, false);
  for (const input of form.querySelectorAll<HTMLInputElement>("[data-destination-key]"))
    input.value = "";

  const provider = form.querySelector<HTMLSelectElement>("[data-destination-provider]");
  if (provider) {
    // A saved destination keeps its kind of storage (spec 59.2).
    const s3 = saved !== null && isS3Provider(saved.provider);
    provider.disabled = saved !== null && !s3;
    for (const option of provider.options) {
      option.hidden = s3 && !isS3Provider(option.value);
      option.disabled = option.hidden;
    }
  }
  setValue(form, "id", saved?.id ?? "");
  if (saved) {
    const { hostKey: _key, signIn, id: _id, ...values } = saved;
    for (const [name, value] of Object.entries(values)) setValue(form, name, value ?? "");
    for (const radio of form.querySelectorAll<HTMLInputElement>("[data-destination-sign-in]"))
      radio.checked = radio.value === (signIn ?? "password");
    drawFields(form);
  } else {
    providerChanged(form);
  }
  form.dataset.api = saved ? "PATCH /backup-destinations/{id}" : "POST /backup-destinations";
  form.dataset.apiToast = saved ? DESTINATION_MESSAGES.saved : DESTINATION_MESSAGES.added;
  const title = dialog.querySelector<HTMLElement>(".nz-dialog-title");
  if (title) title.textContent = saved ? "Edit destination" : "Add destination";
  const submit = form.querySelector<HTMLElement>("[data-destination-submit]");
  if (submit) submit.textContent = saved ? "Save destination" : "Add destination";
  openDialog(dialog, trigger);
}

function deleteCount(trigger: HTMLElement): void {
  const note = document.querySelector<HTMLElement>("[data-destination-delete-count]");
  const count = Number(trigger.dataset.destinationDelete ?? "0");
  if (!note) return;
  note.hidden = count === 0;
  note.textContent =
    count === 1 ? "1 backup schedule writes to it." : `${count} backup schedules write to it.`;
}

export function initDestinations(): void {
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    const pick = (name: string) => target?.closest<HTMLElement>(`[data-destination-${name}]`);
    const form = target?.closest<HTMLFormElement>("[data-destination-form]");
    const opener = pick("open");
    if (opener) {
      event.preventDefault();
      openDestination(opener);
      return;
    }
    const test = pick("test");
    if (test) {
      event.preventDefault();
      void testSaved(test);
      return;
    }
    const remove = pick("delete");
    if (remove) {
      deleteCount(remove);
      return;
    }
    if (!form) return;
    if (pick("check-run")) void testTyped(form);
    else if (pick("key-yes")) answerServerKey(form, true);
    else if (pick("key-back")) answerServerKey(form, false);
    else if (pick("read-key")) {
      clearErrors(form);
      void askServerKey(form, null);
    }
  });

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const form = target.closest<HTMLFormElement>("[data-destination-form]");
    if (!form) return;
    if (target.matches("[data-destination-provider]")) providerChanged(form);
    if (target.matches("[data-destination-sign-in]")) drawFields(form);
    // Before Save looks at the fields: an empty bucket would be refused there.
    if (target.matches('[name="endpoint"]')) tidyAddress(form);
  });

  document.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const form = target.closest<HTMLFormElement>("[data-destination-form]");
    // A key belongs to one address: another address has to show its own.
    if (form && (target.name === "host" || target.name === "port")) drawServerKey(form);
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-destination-form]")) return;
    event.preventDefault();
    void save(form);
  });

  // Nothing typed in the dialog outlives it, and an answer on its way changes nothing.
  document.addEventListener(
    "close",
    (event) => {
      if (!(event.target instanceof HTMLDialogElement) || event.target.id !== "nz-destination")
        return;
      open = { ...NOTHING };
      asked = null;
      event.target.querySelector<HTMLFormElement>("[data-destination-form]")?.reset();
    },
    true,
  );
}
