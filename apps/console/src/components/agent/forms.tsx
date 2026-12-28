import {
  AGENT_MESSAGES,
  type FormRequest,
  MODEL_PROVIDERS,
  type ModelProviderId,
  modelProvider,
  type PickerInput,
  type PickerPurpose,
} from "@nearzero/shared/browser";
import {
  type ClipboardEvent,
  type ComponentProps,
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { openConnectWindow } from "../../lib/agent/connect-window.ts";
import { agentApi, apiPath, failureWords } from "../../lib/agent/http.ts";
import {
  filterOptions,
  moveHighlight,
  optionHref,
  type PickerOption,
  pickerStyle,
  showsSearch,
} from "../../lib/agent/picker.ts";
import type { FormPart, TurnModel } from "../../lib/agent/types.ts";
import {
  counterText,
  ENV_FILE_MAX_BYTES,
  emptyRows,
  formButtons,
  importEnvFile,
  initialRows,
  mergeBody,
  multiLineValue,
  newRow,
  ONE_LINE_RULE,
  type PasteOutcome,
  pasteEnv,
  rowProblems,
  rowsToSave,
  type VariableRow,
} from "../../lib/agent/variables-form.ts";
import { ApiError } from "../../lib/api-error.ts";
import { browserCopyEnvironment, copyText } from "../../lib/copy-text.ts";
import { shellTokens } from "../../lib/shell-tokens.ts";
import { Icon, Tip, useAgent, useStore, workspacePath } from "./context.tsx";
import { Expand, usePresence } from "./motion.tsx";

/** A key field with the eye that shows what was typed; client/secret-fields.ts works the eye. */
function SecretInput(props: Omit<ComponentProps<"input">, "type" | "className">) {
  return (
    <span className="nz-secret">
      <input
        autoComplete="off"
        {...props}
        className="nz-input"
        type="password"
        placeholder={props.placeholder || " "}
      />
      <button
        type="button"
        className="nz-secret-eye"
        data-secret-eye=""
        data-what="what you typed"
        aria-label="Show what you typed"
        title="Show what you typed"
      >
        <Icon name="eye" />
        <Icon name="eye-off" />
      </button>
    </span>
  );
}

/**
 * The secure forms and pickers inside the chat (spec 19.8). Values typed here go straight to
 * the normal API with the person's own session (variables, SSH keys, task scripts, keys); the
 * chat endpoint only learns the outcome and names. After saving, the form forgets the values.
 */

type Of<K extends FormRequest["kind"]> = Extract<FormRequest, { kind: K }>;

interface FormProps<K extends FormRequest["kind"]> {
  turn: TurnModel;
  part: FormPart;
  form: Of<K>;
}

function useAnswer(turn: TurnModel, part: FormPart) {
  const store = useStore();
  return (answer: Record<string, unknown>) => store.answerForm(turn.id, part.formId, answer);
}

function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="nz-inline-error" role="alert">
      <Icon name="alert" />
      <span>{message}</span>
    </p>
  );
}

function errorWords(error: unknown, field?: string): string {
  if (error instanceof ApiError) {
    const first = field ? error.field(field) : undefined;
    return first ?? Object.values(error.fields)[0] ?? error.message;
  }
  return failureWords(error);
}

// ---- Variables

/** From how many characters a name gets a line of its own. */
const LONG_NAME = 22;

function VariablesForm({ turn, part, form }: FormProps<"variables">) {
  const answer = useAnswer(turn, part);
  const card = useRef<HTMLElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState(false);
  const [added, setAdded] = useState<string | null>(null);
  const [rows, setRows] = useState<VariableRow[]>(() => initialRows(form.names));
  const [show, setShow] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "skip" | null>(null);
  const toSave = rowsToSave(rows);
  const empty = emptyRows(rows);
  // Forms asked by 1.4.13 and older say it in their button's words only.
  const buttons = formButtons(rows, form.deploys ?? /deploy\s*$/i.test(form.deployLabel));
  // Up to 1.4.14 the reason said that too; it is behind the ⓘ now.
  const reason = form.reason.replace(/\s*Values go straight to Nearzero;[^.]*\.$/, "");
  // Once something is filled in, the boxes still without a value stand out and are one click away.
  const missing = toSave.length > 0 ? empty : [];

  const update = (key: string, change: Partial<VariableRow>) => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)));
    setRowErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const take = (outcome: PasteOutcome) => {
    setRows(outcome.rows);
    setReport(outcome.report);
    setLeftOut(outcome.leftOut);
    setRowErrors({});
    setError(null);
  };

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > ENV_FILE_MAX_BYTES) {
      setError(`${file.name} is too large. An .env file can be up to 256 KB.`);
      return;
    }
    const outcome = importEnvFile(rows, await file.text(), file.name);
    if (outcome) take(outcome);
    else setError(`${file.name} has no variables. Each line should be NAME=value.`);
  };

  /** The next box without a value, after the one that has focus. */
  const goToEmpty = () => {
    const boxes = Array.from(
      card.current?.querySelectorAll<HTMLInputElement>(".nz-chatvar-value[data-empty]") ?? [],
    );
    const at = boxes.indexOf(document.activeElement as HTMLInputElement);
    boxes[(at + 1) % boxes.length]?.focus();
  };

  const add = () => {
    const row = newRow();
    setRows((current) => [...current, row]);
    setAdded(row.key);
  };
  // A new row is there to be typed in.
  useEffect(() => {
    if (!added) return;
    const row = card.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(added)}"]`);
    row?.querySelector<HTMLInputElement>(".nz-chatvar-name-input")?.focus();
  }, [added]);

  const onPaste = (
    event: ClipboardEvent<HTMLInputElement>,
    key: string,
    field: "name" | "value",
  ) => {
    const text = event.clipboardData.getData("text");
    const outcome = pasteEnv(rows, text);
    if (outcome) {
      event.preventDefault();
      take(outcome);
      return;
    }
    if (field === "value" && multiLineValue(text)) {
      event.preventDefault();
      setRowErrors((current) => ({ ...current, [key]: ONE_LINE_RULE }));
    }
  };

  const save = async () => {
    setError(null);
    const problems = rowProblems(rows);
    if (problems.length > 0) {
      setRowErrors(Object.fromEntries(problems.map((problem) => [problem.key, problem.message])));
      return;
    }
    setBusy("save");
    try {
      const path = apiPath(form.saveTo);
      const current = await agentApi<{
        own: { variables: { name: string }[]; version: number };
      }>("GET", path);
      await agentApi(
        "PUT",
        path,
        mergeBody(
          current.own.variables.map((variable) => variable.name),
          toSave,
          current.own.version,
        ),
      );
    } catch (failure) {
      setBusy(null);
      setError(errorWords(failure));
      return;
    }
    // Saved: the chat learns the names only, then the page forgets the values. Not before: when the
    // chat can't be told, the same button tells it again.
    const names = toSave.map((row) => row.name);
    const problem = await answer({ outcome: "saved", names });
    setBusy(null);
    if (problem) setError(problem);
    else setRows((current) => current.map((row) => ({ ...row, value: "" })));
  };

  const skip = async () => {
    setBusy("skip");
    const problem = await answer({ outcome: "skipped" });
    setBusy(null);
    if (problem) setError(problem);
  };

  return (
    <section
      ref={card}
      className="nz-chatform-card"
      aria-label={`Variables for ${form.service.name}`}
      data-dropping={dropping ? "true" : undefined}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(event) => {
        setDropping(false);
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        void readFile(event.dataTransfer.files[0]);
      }}
    >
      <header className="nz-chatform-head nz-chatvar-head">
        <Icon name="key" />
        <span className="nz-chatform-title">Variables for {form.service.name}</span>
        <Tip label="Where the values go" text={form.hint} />
        <button
          type="button"
          className="nz-btn nz-btn--outline nz-chatvar-import"
          disabled={busy !== null}
          onClick={() => filePicker.current?.click()}
        >
          <Icon name="paperclip" />
          Import .env file
        </button>
        <input
          ref={filePicker}
          type="file"
          hidden
          tabIndex={-1}
          aria-hidden="true"
          data-env-file=""
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            void readFile(file);
          }}
        />
      </header>
      {reason && <p className="nz-chatform-text">{reason}</p>}
      <div className="nz-chatvar-rows">
        {rows.map((row) => (
          <div
            key={row.key}
            className="nz-chatvar-row"
            data-row={row.key}
            data-long={row.name.length > LONG_NAME ? "true" : undefined}
          >
            {row.fixed ? (
              <span className="nz-chatvar-name" title={row.name}>
                {row.name}
              </span>
            ) : (
              <input
                className="nz-input nz-chatvar-name-input"
                aria-label="Name"
                placeholder="NAME"
                value={row.name}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => update(row.key, { name: event.target.value })}
                onPaste={(event) => onPaste(event, row.key, "name")}
              />
            )}
            <input
              className="nz-input nz-chatvar-value"
              aria-label={`Value of ${row.name || "the new variable"}`}
              type={show ? "text" : "password"}
              placeholder="value"
              value={row.value}
              data-empty={missing.includes(row) ? "" : undefined}
              spellCheck={false}
              autoComplete="off"
              data-1p-ignore=""
              data-lpignore="true"
              onChange={(event) => update(row.key, { value: event.target.value })}
              onPaste={(event) => onPaste(event, row.key, "value")}
            />
            {row.fixed ? (
              <span className="nz-chatvar-spacer" aria-hidden="true" />
            ) : (
              <button
                type="button"
                className="nz-btn nz-btn--icon"
                aria-label="Remove this row"
                title="Remove this row"
                onClick={() => setRows((current) => current.filter((item) => item.key !== row.key))}
              >
                <Icon name="close" />
              </button>
            )}
            {rowErrors[row.key] && (
              <p className="nz-field-error nz-chatvar-error">{rowErrors[row.key]}</p>
            )}
          </div>
        ))}
      </div>
      <div className="nz-chatvar-tools">
        <button type="button" className="nz-btn nz-btn--primary" onClick={add}>
          <Icon name="plus" />
          Add a variable
        </button>
        {rows.some((row) => row.value !== "") && (
          <button
            type="button"
            className="nz-btn nz-btn--ghost"
            onClick={() => setShow((value) => !value)}
            aria-pressed={show}
          >
            {show ? "Hide values" : "Show values"}
          </button>
        )}
        <span className="nz-chatvar-counter">
          {missing.length > 0 && (
            <button
              type="button"
              className="nz-chatvar-missing"
              title={missing.map((row) => row.name.trim()).join("\n")}
              onClick={goToEmpty}
            >
              {missing.length} still empty
            </button>
          )}
          <span aria-live="polite">{counterText(rows)}</span>
        </span>
      </div>
      {report && (
        <p className="nz-chatform-hint" role="status">
          {report}
        </p>
      )}
      {leftOut && (
        <p className="nz-inline-note" role="status">
          {leftOut}
        </p>
      )}
      <FormError message={error} />
      <div className="nz-chatform-actions">
        {buttons.save && (
          <button
            type="button"
            className="nz-btn nz-btn--primary"
            disabled={busy !== null}
            onClick={save}
          >
            {busy === "save" ? "Saving…" : buttons.save.label}
          </button>
        )}
        {(buttons.skip || busy === "skip") && (
          <button
            type="button"
            className="nz-btn nz-btn--outline"
            disabled={busy !== null}
            onClick={skip}
          >
            {form.skipLabel}
          </button>
        )}
        {buttons.save?.tip && (
          <Tip label={`What ${buttons.save.label} does`} text={buttons.save.tip} />
        )}
      </div>
    </section>
  );
}

// ---- SSH key

function SshKeyForm({ turn, part, form }: FormProps<"ssh_key">) {
  const answer = useAnswer(turn, part);
  const [name, setName] = useState(form.suggestedName.slice(0, 100));
  const [tab, setTab] = useState<"generate" | "paste">("generate");
  const [generated, setGenerated] = useState<{ publicKey: string; privateKey: string } | null>(
    null,
  );
  const [privateKey, setPrivateKey] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"generate" | "save" | "cancel" | null>(null);
  const tabsId = useId();

  const generate = async () => {
    setError(null);
    setBusy("generate");
    try {
      const reply = await agentApi<{ publicKey: string; privateKey: string }>(
        "POST",
        "/ssh-keys/generate",
        {
          type: "ed25519",
          name: name.trim() || undefined,
        },
      );
      setGenerated({ publicKey: reply.publicKey, privateKey: reply.privateKey });
    } catch (failure) {
      setError(errorWords(failure));
    }
    setBusy(null);
  };

  const save = async () => {
    setError(null);
    const clean = name.trim();
    if (!clean) {
      setError("Give the key a name.");
      return;
    }
    const pair =
      tab === "generate"
        ? generated
        : { privateKey: privateKey.trim(), publicKey: publicKey.trim() };
    if (!pair?.privateKey) {
      setError(tab === "generate" ? "Generate the key first." : "Paste the private key.");
      return;
    }
    setBusy("save");
    let keyId: string;
    try {
      const reply = await agentApi<{ key: { id: string } }>("POST", "/ssh-keys", {
        name: clean,
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
      });
      keyId = reply.key.id;
    } catch (failure) {
      setBusy(null);
      setError(errorWords(failure));
      return;
    }
    // The private key leaves the page's memory once it is saved.
    setGenerated(null);
    setPrivateKey("");
    setPublicKey("");
    const problem = await answer({ outcome: "saved", keyId });
    setBusy(null);
    if (problem) setError(problem);
  };

  const cancel = async () => {
    setBusy("cancel");
    const problem = await answer({ outcome: "cancelled" });
    setBusy(null);
    if (problem) setError(problem);
  };

  return (
    <section className="nz-chatform-card" aria-label="SSH key">
      <header className="nz-chatform-head">
        <Icon name="key" />
        <span className="nz-chatform-title">SSH key</span>
      </header>
      {form.reason && <p className="nz-chatform-text">{form.reason}</p>}
      <label className="nz-chatform-field">
        <span className="nz-label">Name</span>
        <input
          className="nz-input"
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="nz-tabs nz-tabs--lined" role="tablist" aria-label="How to add the key">
        {(["generate", "paste"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            id={`${tabsId}-${value}`}
            aria-selected={tab === value}
            className="nz-tab"
            onClick={() => setTab(value)}
          >
            {value === "generate" ? "Generate" : "Paste"}
          </button>
        ))}
      </div>
      {tab === "generate" ? (
        <div role="tabpanel" aria-labelledby={`${tabsId}-generate`} className="nz-chatform-panel">
          {generated ? (
            <>
              <div className="nz-chatkey-box">
                <code>{generated.publicKey}</code>
                <button
                  type="button"
                  className="nz-btn nz-btn--outline"
                  data-copy={generated.publicKey}
                >
                  Copy
                </button>
              </div>
              <p className="nz-chatform-hint">
                Add this public key to ~/.ssh/authorized_keys on the server.
              </p>
            </>
          ) : (
            <button
              type="button"
              className="nz-btn nz-btn--outline"
              disabled={busy !== null}
              onClick={generate}
            >
              {busy === "generate" ? "Generating…" : "Generate an ED25519 key"}
            </button>
          )}
        </div>
      ) : (
        <div role="tabpanel" aria-labelledby={`${tabsId}-paste`} className="nz-chatform-panel">
          <label className="nz-chatform-field">
            <span className="nz-label">Private key</span>
            <textarea
              className="nz-textarea nz-mono"
              rows={4}
              spellCheck={false}
              autoComplete="off"
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              value={privateKey}
              onChange={(event) => setPrivateKey(event.target.value)}
            />
          </label>
          <label className="nz-chatform-field">
            <span className="nz-label">Public key</span>
            <textarea
              className="nz-textarea nz-mono"
              rows={2}
              spellCheck={false}
              autoComplete="off"
              placeholder="ssh-ed25519 AAAA…"
              value={publicKey}
              onChange={(event) => setPublicKey(event.target.value)}
            />
          </label>
        </div>
      )}
      <FormError message={error} />
      <div className="nz-chatform-actions">
        <button
          type="button"
          className="nz-btn nz-btn--primary"
          disabled={busy !== null}
          onClick={save}
        >
          {busy === "save" ? "Saving…" : "Save key"}
        </button>
        <button
          type="button"
          className="nz-btn nz-btn--outline"
          disabled={busy !== null}
          onClick={cancel}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}

// ---- Task script

interface TaskNote {
  field: string;
  line: number | null;
  message: string;
}

function TaskScriptForm({ turn, part, form }: FormProps<"task_script">) {
  const answer = useAnswer(turn, part);
  const [script, setScript] = useState("");
  const [warnings, setWarnings] = useState<TaskNote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "cancel" | null>(null);
  const create = form.mode === "create";
  const label = warnings
    ? create
      ? "Schedule anyway"
      : "Save anyway"
    : create
      ? "Check and schedule"
      : "Check and save";

  const submit = async () => {
    setError(null);
    if (script.trim() === "") {
      setError("Paste the script first.");
      return;
    }
    setBusy("save");
    const force = warnings !== null;
    let taskId: string | null = null;
    try {
      const path = apiPath(form.saveTo);
      const draft = Object.fromEntries(
        Object.entries(form.draft ?? {}).filter(([, value]) => value !== null && value !== ""),
      );
      const reply = await agentApi<{
        saved: boolean;
        task?: { id: string };
        check?: { warnings: TaskNote[]; errors: TaskNote[] };
      }>(create ? "POST" : "PATCH", path, create ? { ...draft, script, force } : { script, force });
      if (reply.saved && reply.task) taskId = reply.task.id;
      else {
        setWarnings(reply.check?.warnings ?? []);
        if (reply.check?.errors?.length)
          setError(reply.check.errors.map((note) => note.message).join(" "));
      }
    } catch (failure) {
      setError(errorWords(failure, "script"));
    }
    if (!taskId) {
      setBusy(null);
      return;
    }
    setScript("");
    const problem = await answer({ outcome: "saved", taskId });
    setBusy(null);
    if (problem) setError(problem);
  };

  const cancel = async () => {
    setBusy("cancel");
    const problem = await answer({ outcome: "cancelled" });
    setBusy(null);
    if (problem) setError(problem);
  };

  const { summary } = form;
  return (
    <section className="nz-chatform-card" aria-label={`Task ${summary.task}`}>
      <header className="nz-chatform-head">
        <Icon name="tasks" />
        <span className="nz-chatform-title">{create ? "New task" : "Replace the script"}</span>
      </header>
      <dl className="nz-chattask-summary">
        <dt>Task</dt>
        <dd>{summary.task}</dd>
        <dt>Runs</dt>
        <dd>{summary.where}</dd>
        <dt>Schedule</dt>
        <dd>
          <code>{summary.schedule}</code> ({summary.timeZone || "UTC"})
        </dd>
        {summary.nextRun && (
          <>
            <dt>Next run</dt>
            <dd>{summary.nextRun}</dd>
          </>
        )}
        <dt>Shell</dt>
        <dd>{summary.shell}</dd>
      </dl>
      <label className="nz-chatform-field">
        <span className="nz-label">Script</span>
        <textarea
          className="nz-textarea nz-mono nz-chattask-script"
          rows={8}
          spellCheck={false}
          autoComplete="off"
          placeholder={form.placeholder}
          value={script}
          onChange={(event) => {
            setScript(event.target.value);
            setWarnings(null);
          }}
        />
      </label>
      {warnings && warnings.length > 0 && (
        <ul className="nz-chattask-warnings" aria-label="Warnings">
          {warnings.map((note) => (
            <li key={`${note.field}-${note.line}-${note.message}`}>{note.message}</li>
          ))}
        </ul>
      )}
      <FormError message={error} />
      <div className="nz-chatform-actions">
        <button
          type="button"
          className="nz-btn nz-btn--primary"
          disabled={busy !== null}
          onClick={submit}
        >
          {busy === "save" ? "Checking…" : label}
        </button>
        <button
          type="button"
          className="nz-btn nz-btn--outline"
          disabled={busy !== null}
          onClick={cancel}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}

// ---- Model and research keys

function ModelKeyForm({ turn, part, form }: FormProps<"model_key">) {
  const keyId = useId();
  const answer = useAnswer(turn, part);
  const workspace = useAgent((state) => state.workspace);
  // The provider that refused its key first; else OpenRouter, which runs every model.
  const [provider, setProvider] = useState<ModelProviderId>(form.provider ?? "openrouter");
  const info = modelProvider(provider);
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!form.canSave) {
    return (
      <p className="nz-chatform-text">
        Add it in <a href={workspacePath(workspace, form.settingsPath)}>Settings → API keys</a>.
      </p>
    );
  }
  const save = async () => {
    setError(null);
    if (!key.trim()) {
      setError(`Paste your organization's ${info.name} API key.`);
      return;
    }
    setBusy(true);
    try {
      await agentApi("PUT", `/workspace/model-providers/${provider}`, { key: key.trim() });
    } catch (failure) {
      setBusy(false);
      setError(errorWords(failure, "key"));
      return;
    }
    setKey("");
    const problem = await answer({ outcome: "saved" });
    setBusy(false);
    if (problem) setError(problem);
  };
  return (
    <form
      className="nz-chatform-card nz-chatkey-form"
      aria-label="Model provider API key"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label className="nz-chatform-field">
        <span className="nz-label">Provider</span>
        <span className="nz-select-wrap">
          <select
            className="nz-select"
            value={provider}
            onChange={(event) => {
              setProvider(event.target.value as ModelProviderId);
              setError(null);
            }}
          >
            {MODEL_PROVIDERS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <Icon name="chevron-down" />
        </span>
      </label>
      <p className="nz-chatform-text">
        {info.keyHelp} Get a key at{" "}
        <a href={info.keysUrl} target="_blank" rel="noopener noreferrer">
          {info.keysLabel}
        </a>
        .
      </p>
      <div className="nz-chatform-field">
        <label className="nz-label" htmlFor={keyId}>
          {info.name} API key
        </label>
        <SecretInput
          id={keyId}
          placeholder={info.placeholder}
          value={key}
          onChange={(event) => setKey(event.target.value)}
        />
      </div>
      <FormError message={error} />
      <div className="nz-chatform-actions">
        <button type="submit" className="nz-btn nz-btn--primary" disabled={busy}>
          {busy ? "Saving…" : "Save key"}
        </button>
      </div>
    </form>
  );
}

export function ResearchKeyFields({
  canSave,
  whoCanAdd,
  onSave,
}: {
  canSave: boolean;
  whoCanAdd: string;
  onSave: (key: string) => Promise<string | null>;
}) {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!canSave) return <p className="nz-chatform-text">{whoCanAdd}</p>;
  return (
    <form
      className="nz-research-fields"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!key.trim()) {
          setError("Paste your Firecrawl API key.");
          return;
        }
        setBusy(true);
        setError(null);
        const problem = await onSave(key.trim());
        setBusy(false);
        if (problem) setError(problem);
        else setKey("");
      }}
    >
      <SecretInput
        aria-label="Firecrawl API key"
        placeholder="fc-…"
        value={key}
        onChange={(event) => setKey(event.target.value)}
      />
      <button type="submit" className="nz-btn nz-btn--primary" disabled={busy}>
        {busy ? "Checking…" : "Save and turn on"}
      </button>
      <FormError message={error} />
    </form>
  );
}

function ResearchKeyForm({ turn, part, form }: FormProps<"research_key">) {
  const answer = useAnswer(turn, part);
  const store = useStore();
  return (
    <section className="nz-chatform-card" aria-label="Research key">
      <p className="nz-chatform-text">Deep research needs your workspace's Firecrawl API key.</p>
      <ResearchKeyFields
        canSave={form.canSave}
        whoCanAdd={form.whoCanAdd}
        onSave={async (key) => (await store.saveResearchKey(key)) ?? answer({ outcome: "saved" })}
      />
    </section>
  );
}

// ---- Project name and delete

function ProjectNameForm({ turn, part, form }: FormProps<"project_name">) {
  const answer = useAnswer(turn, part);
  const [name, setName] = useState(form.suggestion ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="nz-chatform-card"
      aria-label="Project name"
      onSubmit={async (event) => {
        event.preventDefault();
        const clean = name.trim();
        if (!clean) {
          setError("Enter a name for the project.");
          return;
        }
        if (clean.length > 100) {
          setError("Project names can be up to 100 characters.");
          return;
        }
        setBusy(true);
        const problem = await answer({ outcome: "named", name: clean });
        setBusy(false);
        if (problem) setError(problem);
      }}
    >
      <label className="nz-chatform-field">
        <span className="nz-label">{form.label}</span>
        <input
          className="nz-input"
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <FormError message={error} />
      <div className="nz-chatform-actions">
        <button type="submit" className="nz-btn nz-btn--primary" disabled={busy}>
          Create project
        </button>
      </div>
    </form>
  );
}

function ProjectDeleteForm({ turn, part, form }: FormProps<"project_delete">) {
  const answer = useAnswer(turn, part);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"delete" | "keep" | null>(null);
  const choose = async (outcome: "delete" | "keep") => {
    setBusy(outcome);
    const problem = await answer({ outcome });
    setBusy(null);
    if (problem) setError(problem);
  };
  return (
    <section
      className="nz-chatform-card nz-chatform-card--danger"
      aria-label={`Delete ${form.project.name}`}
    >
      <p className="nz-chatform-text">{form.summary}</p>
      {form.services.length > 0 && (
        <ul className="nz-delete-lines">
          {form.services.map((service) => (
            <li key={service.line}>{service.line}</li>
          ))}
        </ul>
      )}
      <FormError message={error} />
      <div className="nz-chatform-actions">
        <button
          type="button"
          className="nz-btn nz-btn--danger nz-btn--stacked"
          disabled={busy !== null}
          onClick={() => choose("delete")}
        >
          <span>{form.confirmLabel}</span>
          <span className="nz-btn-sub">{form.confirmHint}</span>
        </button>
        <button
          type="button"
          className="nz-btn nz-btn--outline"
          disabled={busy !== null}
          onClick={() => choose("keep")}
        >
          {form.keepLabel}
        </button>
      </div>
    </section>
  );
}

/**
 * A command the Agent wants to run on a server that changes it (spec 34.4): the exact command,
 * which server and user, why, and for a dangerous one what can go wrong. Only this command runs,
 * once, and only after "Run command".
 */
function ServerCommandForm({ turn, part, form }: FormProps<"server_command">) {
  const answer = useAnswer(turn, part);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"run" | "skip" | null>(null);
  const [copied, setCopied] = useState(false);
  const dangerous = form.risk === "dangerous";
  const choose = async (outcome: "run" | "skip") => {
    setBusy(outcome);
    const problem = await answer({ outcome });
    setBusy(null);
    if (problem) setError(problem);
  };
  const copy = async () => {
    setCopied(await copyText(form.command, browserCopyEnvironment()));
    window.setTimeout(() => setCopied(false), 2_000);
  };
  return (
    <section
      className={`nz-chatform-card nz-command-card${dangerous ? " nz-chatform-card--danger" : ""}`}
      aria-label={`Run a command on ${form.server}`}
    >
      <div className="nz-chatform-head">
        <Icon name={dangerous ? "alert" : "terminal"} />
        <p className="nz-chatform-title">
          Run on {form.server} as {form.user}?
        </p>
      </div>
      <p className="nz-chatform-text">{form.reason}</p>
      <div className="nz-command-box">
        <pre className="nz-command-text">
          {/* Coloured like every command to run (spec 45.5); the text is exactly form.command. */}
          <code className="nz-cmd-inline">
            {shellTokens(form.command).map((token, index) =>
              token.kind === "text" ? (
                token.text
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: the pieces never move or change.
                <span key={index} className={`nz-cmd-${token.kind}`}>
                  {token.text}
                </span>
              ),
            )}
          </code>
        </pre>
        <button
          type="button"
          className="nz-command-copy"
          onClick={copy}
          aria-label={copied ? "Copied" : "Copy command"}
          title={copied ? "Copied" : "Copy command"}
        >
          <Icon name={copied ? "check" : "copy"} size={14} />
        </button>
      </div>
      {dangerous && form.warning && (
        <p className="nz-command-warning" role="note">
          <Icon name="alert" size={14} />
          <span>{form.warning}</span>
        </p>
      )}
      <FormError message={error} />
      <div className="nz-chatform-actions">
        <button
          type="button"
          className={`nz-btn ${dangerous ? "nz-btn--danger" : "nz-btn--primary"}`}
          disabled={busy !== null}
          onClick={() => choose("run")}
        >
          Run command
        </button>
        <button
          type="button"
          className="nz-btn nz-btn--outline"
          disabled={busy !== null}
          onClick={() => choose("skip")}
        >
          Don't run
        </button>
      </div>
    </section>
  );
}

// ---- Pickers

/** How often the chat asks whether the Git account is connected while its buttons show (62.2). */
const CONNECT_ASK_MS = 4_000;

/** Goes on by itself once a Git account is connected, in the window it opened or in another. */
function useConnectWatch(turnId: string, on: boolean) {
  const store = useStore();
  useEffect(() => {
    if (!on) return;
    const ask = () => {
      if (document.visibilityState === "visible") void store.checkConnected(turnId);
    };
    const timer = window.setInterval(ask, CONNECT_ASK_MS);
    window.addEventListener("focus", ask);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", ask);
    };
  }, [store, turnId, on]);
}

/** A picker's own field (62.2, 62.3): a repository's link, a new project's name. */
function PickerField({
  input,
  busy,
  onUse,
  onClose,
}: {
  input: PickerInput;
  busy: boolean;
  onUse: (text: string) => void;
  /** Where a button brought it in: Escape puts it away, and it has focus from the start. */
  onClose?: () => void;
}) {
  const [text, setText] = useState(input.suggestion ?? "");
  const box = useRef<HTMLInputElement>(null);
  const opened = onClose !== undefined;
  useEffect(() => {
    if (!opened) return;
    box.current?.focus({ preventScroll: true });
    box.current?.select();
  }, [opened]);
  const clean = text.replace(/\s+/g, " ").trim();
  return (
    <form
      className="nz-picker-field"
      onSubmit={(event) => {
        event.preventDefault();
        if (clean) onUse(clean);
      }}
    >
      <input
        ref={box}
        className="nz-input"
        aria-label={input.label}
        value={text}
        placeholder={input.placeholder}
        maxLength={input.kind === "project_name" ? 100 : 500}
        inputMode={input.kind === "repository_link" ? "url" : undefined}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !onClose) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
      />
      <button type="submit" className="nz-btn nz-btn--primary" disabled={busy || clean === ""}>
        {input.button}
      </button>
    </form>
  );
}

/** The button that brings the field in, for a form an older version asked too. */
function openLabel(input: PickerInput): string {
  return input.open ?? (input.kind === "project_name" ? "New project" : "Paste a link");
}

function PickerForm({ turn, part, form }: FormProps<"picker">) {
  const answer = useAnswer(turn, part);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const connects = form.purpose === "provider" && form.options.some((option) => optionHref(option));
  useConnectWatch(turn.id, connects);
  const style = pickerStyle(form.options, form.purpose);
  const { input } = form;
  const alone = form.options.length === 0;
  const [typing, setTyping] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const field = useId();
  // In the same row as the options (66.4): the field slides in under them on click.
  const open = input && !alone && (
    <button
      ref={opener}
      type="button"
      className="nz-btn nz-btn--outline nz-picker-option nz-picker-open"
      aria-expanded={typing}
      aria-controls={field}
      disabled={busy}
      onClick={() => setTyping((value) => !value)}
    >
      <Icon name={input.kind === "project_name" ? "plus" : "link"} />
      <span className="nz-picker-label">{openLabel(input)}</span>
    </button>
  );
  const use = async (text: string) => {
    setBusy(true);
    setError(null);
    const problem = await answer({ outcome: "typed", text, label: text });
    setBusy(false);
    if (problem) setError(problem);
  };
  const choose = async (option: PickerOption) => {
    const href = optionHref(option);
    if (href) {
      window.location.assign(href);
      return;
    }
    setBusy(true);
    setError(null);
    const problem = await answer({ outcome: "chosen", option: option.value, label: option.label });
    setBusy(false);
    if (problem) setError(problem);
  };
  return (
    <section className="nz-chatform-card nz-picker" aria-label={form.title}>
      <p className="nz-chatform-title">{form.title}</p>
      {alone ? null : style === "buttons" ? (
        <div className="nz-picker-buttons">
          {form.options.map((option) => {
            const href = optionHref(option);
            const inner = (
              <>
                {form.purpose === "provider" && <Icon name={href ? "git" : "check"} />}
                <span className="nz-picker-label">{option.label}</span>
                {option.description && <span className="nz-picker-desc">{option.description}</span>}
              </>
            );
            // A Connect button goes to Git provider settings and comes back to this chat.
            return href ? (
              <a
                key={option.value}
                href={href}
                className="nz-btn nz-btn--outline nz-picker-option"
                data-prefetch="false"
                onClick={(event) => {
                  if (!connects || event.metaKey || event.ctrlKey || event.shiftKey) return;
                  if (!openConnectWindow(href)) return;
                  event.preventDefault();
                  setConnecting(true);
                }}
              >
                {inner}
              </a>
            ) : (
              <button
                key={option.value}
                type="button"
                className="nz-btn nz-btn--outline nz-picker-option"
                disabled={busy}
                onClick={() => choose(option)}
              >
                {inner}
              </button>
            );
          })}
          {open}
        </div>
      ) : (
        <div className="nz-picker-buttons">
          <Dropdown
            options={form.options}
            label={DROPDOWN_LABELS[form.purpose] ?? "Choose"}
            disabled={busy}
            onChoose={choose}
          />
          {open}
        </div>
      )}
      {connecting && (
        <p className="nz-inline-note" role="status">
          Finish connecting in the window that opened. The Agent goes on here by itself.
        </p>
      )}
      {input && alone && <PickerField input={input} busy={busy} onUse={use} />}
      {input && !alone && (
        <div id={field} className="nz-picker-more">
          <Expand open={typing}>
            <PickerField
              input={input}
              busy={busy}
              onUse={use}
              onClose={() => {
                setTyping(false);
                opener.current?.focus();
              }}
            />
          </Expand>
        </div>
      )}
      <FormError message={error} />
    </section>
  );
}

/** What the closed dropdown says, by what it asks for. */
const DROPDOWN_LABELS: Partial<Record<PickerPurpose, string>> = {
  provider: "Choose a Git account",
  repository: "Choose a repository",
  branch: "Choose a branch",
  project: "Choose a project",
  server: "Choose a server",
  service: "Choose a service",
};

function Dropdown({
  options,
  label,
  disabled,
  onChoose,
}: {
  options: PickerOption[];
  label: string;
  disabled: boolean;
  onChoose: (option: PickerOption) => void;
}) {
  const [open, setOpen] = useState(false);
  // The list stays for its fade out (spec 21.7).
  const presence = usePresence<HTMLDivElement>(open);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const listId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const shown = useMemo(() => filterOptions(options, query), [options, query]);
  const search = showsSearch(options);

  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  useEffect(() => {
    setHighlight(shown.length > 0 ? 0 : -1);
  }, [shown]);

  const onKey = (event: KeyboardEvent) => {
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      setHighlight((current) => moveHighlight(current, shown.length, event.key));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = shown[highlight];
      if (option) {
        setOpen(false);
        onChoose(option);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    }
  };

  return (
    <div className="nz-dropdown">
      <button
        ref={buttonRef}
        type="button"
        className="nz-btn nz-btn--outline nz-dropdown-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="nz-picker-label">{label}</span>
        <span className="nz-dropdown-count">{options.length}</span>
        <Icon name="chevron-down" />
      </button>
      {presence.mounted && (
        // biome-ignore lint/a11y/noStaticElementInteractions: keys from the search box bubble here.
        <div
          ref={presence.ref}
          className="nz-dropdown-panel"
          data-motion={presence.leaving ? "out" : undefined}
          inert={presence.leaving}
          onKeyDown={onKey}
        >
          {search && (
            <input
              ref={searchRef}
              className="nz-input"
              aria-label="Search"
              placeholder="Search…"
              value={query}
              aria-controls={listId}
              aria-activedescendant={highlight >= 0 ? `${listId}-${highlight}` : undefined}
              onChange={(event) => setQuery(event.target.value)}
            />
          )}
          <div
            id={listId}
            role="listbox"
            tabIndex={search ? -1 : 0}
            className="nz-dropdown-list"
            aria-activedescendant={highlight >= 0 ? `${listId}-${highlight}` : undefined}
            ref={(node) => {
              if (node && !search && open) node.focus();
            }}
          >
            {shown.length === 0 ? (
              <p className="nz-dropdown-empty">Nothing matches.</p>
            ) : (
              shown.map((option, index) => (
                <div
                  key={option.value}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === highlight}
                  tabIndex={-1}
                  className="nz-dropdown-option"
                  onMouseEnter={() => setHighlight(index)}
                  onClick={() => {
                    setOpen(false);
                    onChoose(option);
                  }}
                  onKeyDown={onKey}
                >
                  <span className="nz-picker-label">{option.label}</span>
                  {option.description && (
                    <span className="nz-picker-desc">{option.description}</span>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- One form in a turn

/** What a form asked for, beside "Not answered" (62.5). */
function askedFor(form: FormRequest): string {
  switch (form.kind) {
    case "variables":
      return `Variables for ${form.service.name}`;
    case "ssh_key":
      return "SSH key";
    case "task_script":
      return "Task script";
    case "model_key":
      return "Model provider key";
    case "research_key":
      return "Deep research key";
    case "project_name":
      return form.label;
    case "project_delete":
      return "Deleting a project";
    case "server_command":
      return "Running a command";
    case "picker":
      return form.title;
    default:
      return "A question";
  }
}

export function FormSlot({
  turn,
  part,
  active,
  authorName,
}: {
  turn: TurnModel;
  part: FormPart;
  active: boolean;
  authorName: string | null;
}) {
  if (part.answered) {
    if (part.answered.asMessage) {
      return (
        <div className="nz-question nz-question--inline">
          <div className="nz-bubble">{part.answered.label}</div>
        </div>
      );
    }
    return (
      <p className="nz-chatform-done">
        <Icon name="check" />
        <span>{part.answered.label}</span>
      </p>
    );
  }
  if (!active) {
    const waitingHere = turn.live && turn.state === "waiting";
    return (
      <p className="nz-chatform-done nz-chatform-done--muted">
        <Icon name="info" />
        <span>
          {waitingHere
            ? `Waiting for ${authorName ?? "the person who started this session"}.`
            : `${askedFor(part.form)} · ${AGENT_MESSAGES.formUnanswered}`}
        </span>
      </p>
    );
  }
  const form = part.form;
  switch (form.kind) {
    case "variables":
      return <VariablesForm turn={turn} part={part} form={form} />;
    case "ssh_key":
      return <SshKeyForm turn={turn} part={part} form={form} />;
    case "task_script":
      return <TaskScriptForm turn={turn} part={part} form={form} />;
    case "model_key":
      return <ModelKeyForm turn={turn} part={part} form={form} />;
    case "research_key":
      return <ResearchKeyForm turn={turn} part={part} form={form} />;
    case "project_name":
      return <ProjectNameForm turn={turn} part={part} form={form} />;
    case "project_delete":
      return <ProjectDeleteForm turn={turn} part={part} form={form} />;
    case "server_command":
      return <ServerCommandForm turn={turn} part={part} form={form} />;
    case "picker":
      return <PickerForm turn={turn} part={part} form={form} />;
    default:
      return null;
  }
}
