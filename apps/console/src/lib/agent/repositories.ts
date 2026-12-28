import type { RepositoryRecord, StepRecords } from "@nearzero/shared/browser";

/**
 * The repositories the Agent looked up, as one table in the chat (spec 66.3): several accounts
 * read one after the other are still one list, the one that changed last first.
 */
export interface RepositoryList {
  rows: RepositoryRecord[];
  accounts: string[];
  more: boolean;
}

/** From how many rows the table has a search box. */
export const SEARCH_REPOSITORIES_FROM = 9;

const RECORD_KIND: StepRecords["kind"] = "repositories";

/** What a step's event says it found, or null when there is nothing the chat can draw. */
export function readRecords(value: unknown): StepRecords | null {
  const given = value as Partial<StepRecords> | null | undefined;
  if (!given || given.kind !== RECORD_KIND || !Array.isArray(given.rows)) return null;
  const rows = given.rows.filter(
    (row) => typeof row?.name === "string" && typeof row.account === "string",
  );
  return rows.length > 0 ? { kind: RECORD_KIND, rows, more: given.more === true } : null;
}

export function repositoryList(
  steps: readonly { records?: StepRecords | null }[],
): RepositoryList | null {
  const rows = new Map<string, RepositoryRecord>();
  let more = false;
  for (const { records } of steps) {
    if (!records) continue;
    more ||= records.more;
    for (const row of records.rows) rows.set(`${row.account}\n${row.name}`, row);
  }
  if (rows.size === 0) return null;
  const changed = (row: RepositoryRecord) => (row.updatedAt ? Date.parse(row.updatedAt) : 0) || 0;
  const ordered = [...rows.values()].sort(
    (a, b) => changed(b) - changed(a) || a.name.localeCompare(b.name),
  );
  return { rows: ordered, accounts: [...new Set(ordered.map((row) => row.account))].sort(), more };
}

/** The rows with every word of the search in their name or account. */
export function searchRepositories(
  rows: readonly RepositoryRecord[],
  query: string,
): readonly RepositoryRecord[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return rows;
  return rows.filter((row) => {
    const text = `${row.name} ${row.account}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** "acme/web" as its owner ("acme/") and its own name ("web"). */
export function nameParts(name: string): { owner: string; own: string } {
  const at = name.lastIndexOf("/") + 1;
  return { owner: name.slice(0, at), own: name.slice(at) };
}
