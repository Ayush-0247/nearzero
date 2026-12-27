import { type Capability, FLAT_SCOPE_INFO } from "@nearzero/shared";
import { fromLabel } from "../lib/access-text.ts";
import {
  dropEmptyParents,
  scopeFromTicked,
  type TreeKey,
  type TreeShape,
  tickedFromScope,
  toggleNode,
} from "../lib/access-tree.ts";
import type { AccessScope } from "../lib/data/types.ts";

/**
 * Reads and fills an AccessEditor (components/members/AccessEditor.astro): capabilities, the
 * project tree (ticking a child ticks its parents, unticking a parent unticks its children),
 * servers, Git accounts, backup destinations, notification channels, DNS zones and SSH keys, each
 * with an "all, including new ones" switch that covers its list (spec 32.13).
 *
 * Two things can tick a box: the grant being edited, and, in the member dialog, a policy or role
 * that gives it already (spec 60.5). What the grant itself says is kept in `own`; a box given some
 * other way shows ticked and locked with where it comes from, and is never saved as a direct
 * grant. Taking the policy away gives the box back as it was.
 */

/** The kinds listed as [data-thing="<kind>"] (spec 32.13). */
const THING_KINDS = ["backup_destination", "notification_channel", "dns_zone", "ssh_key"] as const;
type ThingKind = (typeof THING_KINDS)[number];

export interface Grants {
  capabilities: Capability[];
  scope: AccessScope;
}

/** What each box's own grant says, whatever it shows. */
const own = new WeakMap<HTMLInputElement, boolean>();
/** What policies and the role give already, by item key (access-tree.ts grantSources). */
const given = new WeakMap<HTMLElement, Map<string, string[]>>();

const EVERY_BOX =
  "[data-capability], [data-all], [data-tree-key], [data-server], [data-git], [data-thing]";

function inputs(root: HTMLElement, selector: string): HTMLInputElement[] {
  return Array.from(root.querySelectorAll<HTMLInputElement>(selector));
}

/** The box's item key, as the "From" marks and grantSources name it. */
function keyOf(input: HTMLInputElement): string {
  const { all, treeKey, thing } = input.dataset;
  if (all !== undefined) return `all:${all}`;
  if (treeKey !== undefined) return treeKey;
  if (thing !== undefined) return `${thing}:${input.value}`;
  if (input.dataset.server !== undefined) return `server:${input.value}`;
  if (input.dataset.git !== undefined) return `git:${input.value}`;
  return `capability:${input.value}`;
}

/** The "all" switch that covers this box, if its kind has one. */
function allOf(input: HTMLInputElement): string | null {
  if (input.dataset.treeKey !== undefined) return "projects";
  if (input.dataset.server !== undefined) return "servers";
  if (input.dataset.git !== undefined) return "git";
  return input.dataset.thing ?? null;
}

export function treeShape(root: HTMLElement): TreeShape {
  const parent = new Map<TreeKey, TreeKey>();
  const children = new Map<TreeKey, TreeKey[]>();
  for (const input of inputs(root, "[data-tree-key]")) {
    const key = input.dataset.treeKey as TreeKey;
    children.set(key, children.get(key) ?? []);
    const up = input.dataset.treeParent as TreeKey | undefined;
    if (up) {
      parent.set(key, up);
      const list = children.get(up) ?? [];
      list.push(key);
      children.set(up, list);
    }
  }
  return { parent, children };
}

/** Ids a scope names that this page's lists don't show (kept so saving never drops them). */
interface HiddenIds {
  tree: TreeKey[];
  servers: string[];
  git: string[];
  things: Record<ThingKind, string[]>;
}
const hidden = new WeakMap<HTMLElement, HiddenIds>();

function noThings(): Record<ThingKind, string[]> {
  return { backup_destination: [], notification_channel: [], dns_zone: [], ssh_key: [] };
}

function isAll(root: HTMLElement, name: string): boolean {
  const input = root.querySelector<HTMLInputElement>(`[data-all="${name}"]`);
  return (input && own.get(input)) || (given.get(root)?.has(`all:${name}`) ?? false);
}

/**
 * The projects and environments the grant itself gives whole while a policy or the role gives only
 * part of them: they stay the grant's own, to be seen and unticked, and say "everything in it".
 */
function ownWhole(root: HTMLElement, sources: ReadonlyMap<string, string[]>): Set<string> {
  const { children } = treeShape(root);
  const granted = new Set(
    inputs(root, "[data-tree-key]")
      .filter((input) => own.get(input))
      .map((input) => input.dataset.treeKey as TreeKey),
  );
  return new Set(
    [...granted].filter(
      (key) =>
        !sources.has(`whole:${key}`) && !(children.get(key) ?? []).some((c) => granted.has(c)),
    ),
  );
}

/** Draws every box from what is granted and what is given already. */
function draw(root: HTMLElement): void {
  const sources = given.get(root) ?? new Map<string, string[]>();
  const whole = ownWhole(root, sources);
  for (const input of inputs(root, EVERY_BOX)) {
    const all = allOf(input);
    const key = keyOf(input);
    const locked = (sources.has(key) && !whole.has(key)) || (all !== null && isAll(root, all));
    input.checked = locked || own.get(input) === true;
    input.disabled = locked;
    input.closest("label")?.toggleAttribute("data-covered", locked);
  }
  for (const slot of root.querySelectorAll<HTMLElement>("[data-from]")) {
    const label = fromLabel(sources.get(slot.dataset.from ?? "") ?? []);
    slot.textContent = label;
    slot.hidden = label === "" || whole.has(slot.dataset.from ?? "");
  }
  // A project or environment ticked with nothing under it ticked gives all of it.
  const everything = isAll(root, "projects");
  const shape = treeShape(root);
  const ticked = new Set(
    inputs(root, "[data-tree-key]")
      .filter((input) => input.checked)
      .map((input) => input.dataset.treeKey as TreeKey),
  );
  for (const input of inputs(root, "[data-tree-key]")) {
    const note = input.closest("label")?.querySelector<HTMLElement>("[data-tree-whole]");
    const key = input.dataset.treeKey as TreeKey;
    const under = shape.children.get(key) ?? [];
    if (note)
      note.hidden =
        everything || !ticked.has(key) || (!whole.has(key) && under.some((c) => ticked.has(c)));
  }
  drawValues(root);
}

/** What each fold gives so far, at the right of its header. */
function drawValues(root: HTMLElement): void {
  for (const part of root.querySelectorAll<HTMLElement>("[data-access-part]")) {
    const value = part.querySelector<HTMLElement>("[data-access-value]");
    const name = part.dataset.accessPart ?? "";
    if (!value) continue;
    if (name === "capabilities") {
      const count = inputs(part, "[data-capability]:checked").length;
      value.textContent = count === 0 ? "Nothing extra" : `${count} allowed`;
      continue;
    }
    const chosen =
      name === "projects"
        ? inputs(part, '[data-tree-key^="project:"]:checked').length
        : inputs(part, "[data-server]:checked, [data-git]:checked, [data-thing]:checked").length;
    const shared = part.querySelector("[data-git-shared]") !== null;
    value.textContent = isAll(root, name)
      ? "All"
      : chosen > 0
        ? `${chosen} given`
        : shared
          ? "Shared ones"
          : "None";
  }
}

export function fillEditor(root: HTMLElement, grants: Grants): void {
  given.delete(root);
  const capabilities = new Set<string>(grants.capabilities);
  for (const input of inputs(root, "[data-capability]"))
    own.set(input, capabilities.has(input.value));
  const ticked = tickedFromScope(grants.scope);
  const shown = new Set<string>();
  for (const input of inputs(root, "[data-tree-key]")) {
    const key = input.dataset.treeKey as TreeKey;
    own.set(input, ticked.has(key));
    shown.add(key);
  }
  /** Ticks the ids a scope names in one list, and gives back those the list doesn't show. */
  const fill = (selector: string, ids: readonly string[]): string[] => {
    const wanted = new Set(ids);
    for (const input of inputs(root, selector)) {
      own.set(input, wanted.has(input.value));
      wanted.delete(input.value);
    }
    return [...wanted];
  };
  const things = noThings();
  for (const kind of THING_KINDS) {
    things[kind] = fill(`[data-thing="${kind}"]`, grants.scope[FLAT_SCOPE_INFO[kind].ids] ?? []);
  }
  hidden.set(root, {
    tree: Array.from(ticked).filter((key) => !shown.has(key)),
    servers: fill("[data-server]", grants.scope.serverIds),
    git: fill("[data-git]", grants.scope.gitAccountIds),
    things,
  });
  const set = (name: string, value: boolean) => {
    const input = root.querySelector<HTMLInputElement>(`[data-all="${name}"]`);
    if (input) own.set(input, value);
  };
  set("projects", grants.scope.allProjects);
  set("servers", grants.scope.allServers);
  set("git", grants.scope.allGitAccounts);
  for (const kind of THING_KINDS) set(kind, grants.scope[FLAT_SCOPE_INFO[kind].all] ?? false);
  for (const fold of root.querySelectorAll<HTMLDetailsElement>("[data-access-part]"))
    fold.open = false;
  draw(root);
}

/** What the grant itself gives: never what a policy or the role gives already. */
export function readEditor(root: HTMLElement): Grants {
  const extra = hidden.get(root) ?? { tree: [], servers: [], git: [], things: noThings() };
  const granted = (selector: string) => inputs(root, selector).filter((input) => own.get(input));
  const all = (name: string) => granted(`[data-all="${name}"]`).length > 0;
  const chosen = (selector: string) => granted(selector).map((input) => input.value);
  const ticked = granted("[data-tree-key]").map((input) => input.dataset.treeKey as TreeKey);
  const allProjects = all("projects");
  const allServers = all("servers");
  const allGitAccounts = all("git");
  const thing = (kind: ThingKind): string[] =>
    all(kind) ? [] : [...chosen(`[data-thing="${kind}"]`), ...extra.things[kind]];
  const tree = allProjects
    ? { projectIds: [], environmentIds: [], serviceIds: [] }
    : scopeFromTicked([...ticked, ...extra.tree]);
  return {
    capabilities: chosen("[data-capability]") as Capability[],
    scope: {
      allProjects,
      ...tree,
      allServers,
      serverIds: allServers ? [] : [...chosen("[data-server]"), ...extra.servers],
      allGitAccounts,
      gitAccountIds: allGitAccounts ? [] : [...chosen("[data-git]"), ...extra.git],
      allBackupDestinations: all("backup_destination"),
      backupDestinationIds: thing("backup_destination"),
      allNotificationChannels: all("notification_channel"),
      notificationChannelIds: thing("notification_channel"),
      allDnsZones: all("dns_zone"),
      dnsZoneIds: thing("dns_zone"),
      allSshKeys: all("ssh_key"),
      sshKeyIds: thing("ssh_key"),
    },
  };
}

/** Shows what policies and the role give already: ticked, locked and marked with their names. */
export function showSources(root: HTMLElement, sources: Map<string, string[]>): void {
  given.set(root, sources);
  draw(root);
}

export function initAccessEditors(): void {
  document.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.matches(EVERY_BOX)) return;
    const root = input.closest<HTMLElement>("[data-access-editor]");
    if (!root) return;
    own.set(input, input.checked);
    const key = input.dataset.treeKey as TreeKey | undefined;
    if (key) {
      const boxes = inputs(root, "[data-tree-key]");
      const before = new Set(
        boxes
          .filter((item) => item !== input && own.get(item))
          .map((item) => item.dataset.treeKey as TreeKey),
      );
      if (!input.checked) before.add(key);
      const shape = treeShape(root);
      let after = toggleNode(shape, before, key, input.checked);
      // A parent a policy gives is locked, so nobody could untick it here: once nothing under it
      // is ticked it must not stay behind as a direct grant of everything in it.
      if (!input.checked) {
        const sources = given.get(root);
        after = dropEmptyParents(shape, after, key, (parent) => sources?.has(parent) ?? false);
      }
      for (const item of boxes) own.set(item, after.has(item.dataset.treeKey as TreeKey));
    }
    draw(root);
  });
}
