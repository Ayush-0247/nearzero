import { sendForm } from "./api.ts";

/**
 * Traefik's files (spec 18.3, 60.8): a file opens read-only; Edit makes it editable, shows what
 * can go wrong and enables Save, which sends the text exactly as typed (no trimming: whitespace
 * is YAML's structure). The control plane refuses invalid YAML or configuration with the line and reason,
 * shown under the editor; a saved file shows "Router config updated" and the page reloads.
 * Another file or server asks first while there are changes that aren't saved.
 */

function partsOf(form: HTMLFormElement) {
  return {
    text: form.querySelector<HTMLTextAreaElement>("[data-router-file-text]"),
    save: form.querySelector<HTMLButtonElement>("[data-router-save]"),
    warning: form.querySelector<HTMLElement>("[data-router-warning]"),
  };
}

/** Whether leaving would lose something (client/navigation.ts asks then). */
function setUnsaved(form: HTMLFormElement, unsaved: boolean): void {
  const mark = form
    .closest("[data-router-files-page]")
    ?.querySelector<HTMLElement>("[data-router-unsaved]");
  if (mark) mark.hidden = !unsaved;
}

const oneNewline = (text: string) => text.replace(/\r\n?/g, "\n");

export function initRouterFiles(): void {
  document.addEventListener("input", (event) => {
    const text = event.target;
    if (!(text instanceof HTMLTextAreaElement) || text.dataset.routerFileText === undefined) return;
    const form = text.closest<HTMLFormElement>("[data-router-file-form]");
    if (form) setUnsaved(form, oneNewline(text.value) !== oneNewline(text.defaultValue));
  });

  document.addEventListener("nz:api-success", (event) => {
    const form = event.target;
    if (form instanceof HTMLFormElement && form.dataset.routerFileForm !== undefined)
      setUnsaved(form, false);
  });

  document.addEventListener("change", (event) => {
    const toggle = event.target;
    if (!(toggle instanceof HTMLInputElement) || toggle.dataset.routerEditMode === undefined)
      return;
    const form = toggle.closest<HTMLFormElement>("[data-router-file-form]");
    if (!form) return;
    const { text, save, warning } = partsOf(form);
    if (text) {
      text.readOnly = !toggle.checked;
      if (toggle.checked) text.focus();
    }
    if (save) save.disabled = !toggle.checked;
    if (warning) warning.hidden = !toggle.checked;
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.dataset.routerFileForm === undefined) return;
    event.preventDefault();
    const { text } = partsOf(form);
    if (!text || text.readOnly || form.hasAttribute("data-busy")) return;
    void sendForm(form, { contents: text.value });
  });
}
