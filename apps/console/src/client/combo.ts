/**
 * A text field with the console's own dropdown of suggestions (spec 62.8), in place of the
 * browser's: `data-combo` names the <datalist> its choices are kept in, so what fills that list
 * needs nothing else. Everything shows when it opens; typing narrows it, and what isn't in the list
 * can still be typed. Arrow keys move, Enter picks, Escape closes (WAI-ARIA combobox).
 */

/** How many choices are drawn at once: typing finds the rest. */
const SHOWN = 100;

interface Open {
  input: HTMLInputElement;
  list: HTMLElement;
  source: HTMLDataListElement;
  watcher: MutationObserver;
  /** Whether the person typed since it opened: until then the value filters nothing. */
  typed: boolean;
  active: number;
}

let open: Open | null = null;

const comboOf = (target: EventTarget | null) =>
  target instanceof HTMLInputElement && target.dataset.combo ? target : null;

function values(source: HTMLDataListElement): string[] {
  return [...new Set(Array.from(source.options, (option) => option.value).filter(Boolean))];
}

/** The choices to draw: those that start with what was typed first, then those that hold it. */
export function matching(all: readonly string[], typed: string): string[] {
  const needle = typed.trim().toLowerCase();
  if (!needle) return all.slice(0, SHOWN);
  const holds = all.filter((value) => value.toLowerCase().includes(needle));
  const starts = holds.filter((value) => value.toLowerCase().startsWith(needle));
  return [...starts, ...holds.filter((value) => !starts.includes(value))].slice(0, SHOWN);
}

function place({ input, list }: Open): void {
  const anchor = input.closest<HTMLElement>("[data-combo-anchor]") ?? input;
  const box = anchor.getBoundingClientRect();
  const below = window.innerHeight - box.bottom - 12;
  const above = box.top - 12;
  const up = below < Math.min(list.scrollHeight, 240) && above > below;
  list.style.left = `${box.left}px`;
  list.style.width = `${box.width}px`;
  list.style.maxHeight = `${Math.min(240, Math.max(96, up ? above : below))}px`;
  list.style.top = up ? "auto" : `${box.bottom + 4}px`;
  list.style.bottom = up ? `${window.innerHeight - box.top + 4}px` : "auto";
}

function mark(at: number): void {
  if (!open) return;
  const options = open.list.querySelectorAll<HTMLElement>("[role=option]");
  open.active = options.length === 0 ? -1 : (at + options.length) % options.length;
  options.forEach((option, index) => {
    option.dataset.active = String(index === open?.active);
  });
  const active = options[open.active];
  if (active) {
    open.input.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  } else open.input.removeAttribute("aria-activedescendant");
}

function draw(): void {
  if (!open) return;
  const { input, list, source, typed } = open;
  const shown = matching(values(source), typed ? input.value : "");
  if (shown.length === 0) {
    if (list.matches(":popover-open")) list.hidePopover();
    input.setAttribute("aria-expanded", "false");
    return;
  }
  list.replaceChildren(
    ...shown.map((value, index) => {
      const option = document.createElement("div");
      option.className = "nz-combo-option";
      option.id = `${list.id}-${index}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(value === input.value));
      option.dataset.value = value;
      option.textContent = value;
      return option;
    }),
  );
  if (!list.matches(":popover-open")) list.showPopover();
  input.setAttribute("aria-expanded", "true");
  place(open);
  mark(typed ? 0 : shown.indexOf(input.value));
  if (!typed && !shown.includes(input.value)) {
    open.active = -1;
    for (const option of list.children) (option as HTMLElement).dataset.active = "false";
  }
}

function show(input: HTMLInputElement, typed = false): void {
  if (open?.input === input) {
    open.typed ||= typed;
    draw();
    return;
  }
  close();
  const source = document.getElementById(input.dataset.combo ?? "");
  if (!(source instanceof HTMLDataListElement) || input.disabled || input.readOnly) return;
  const list = document.createElement("div");
  list.className = "nz-pop nz-combo-list";
  list.id = `${input.id || input.dataset.combo}-list`;
  list.setAttribute("role", "listbox");
  list.popover = "manual";
  // Beside the field: in a dialog, what stands outside it can't be clicked.
  input.after(list);
  input.setAttribute("aria-controls", list.id);
  // A list that is still loading is drawn as its choices come.
  const watcher = new MutationObserver(draw);
  watcher.observe(source, { childList: true });
  open = { input, list, source, watcher, typed, active: -1 };
  draw();
}

function close(): void {
  if (!open) return;
  const { input, list, watcher } = open;
  open = null;
  watcher.disconnect();
  list.remove();
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
  input.removeAttribute("aria-controls");
}

function pick(value: string): void {
  if (!open) return;
  const { input } = open;
  input.value = value;
  close();
  picking = true;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  picking = false;
}

/** What a pick tells the page isn't the person typing: the list stays closed. */
let picking = false;

export function initCombos(): void {
  document.addEventListener("click", (event) => {
    const input = comboOf(event.target);
    if (input) show(input);
  });
  document.addEventListener("input", (event) => {
    const input = picking ? null : comboOf(event.target);
    if (input) show(input, true);
  });
  // The field keeps the keyboard while its list is clicked or scrolled.
  document.addEventListener("pointerdown", (event) => {
    const target = event.target as Element | null;
    if (open?.list.contains(target)) event.preventDefault();
    else if (open && target !== open.input) close();
  });
  document.addEventListener("mousedown", (event) => {
    if (open?.list.contains(event.target as Element | null)) event.preventDefault();
  });
  document.addEventListener("click", (event) => {
    const option = (event.target as Element | null)?.closest<HTMLElement>(".nz-combo-option");
    if (option && open?.list.contains(option)) pick(option.dataset.value ?? "");
  });
  document.addEventListener(
    "keydown",
    (event) => {
      const input = comboOf(event.target);
      if (!input || event.isComposing) return;
      const showing = open?.input === input && open.list.matches(":popover-open");
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!showing) show(input);
        else
          mark(
            (open?.active ?? -1) + (event.key === "ArrowDown" ? 1 : open?.active === -1 ? 0 : -1),
          );
      } else if (event.key === "Enter" && showing) {
        const value = open?.list.querySelector<HTMLElement>('[data-active="true"]')?.dataset.value;
        // With nothing marked, Enter is the form's own.
        if (value === undefined) return close();
        event.preventDefault();
        event.stopPropagation();
        pick(value);
      } else if (event.key === "Escape" && showing) {
        // Only the list closes, not the dialog around it.
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    },
    true,
  );
  document.addEventListener("focusout", (event) => {
    if (open && event.target === open.input) close();
  });
  document.addEventListener(
    "scroll",
    (event) => {
      if (open && !open.list.contains(event.target as Node)) place(open);
    },
    true,
  );
  // Not closed: on a phone, the keyboard that opens for the field changes the size too.
  window.addEventListener("resize", () => {
    if (open) place(open);
  });
  document.addEventListener("astro:before-swap", close);
}
