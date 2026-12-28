import { memo, useMemo, useState } from "react";
import {
  nameParts,
  type RepositoryList,
  SEARCH_REPOSITORIES_FROM,
  searchRepositories,
} from "../../lib/agent/repositories.ts";
import { fullDate, pastTime, shortPastTime } from "../../lib/time.ts";
import { Icon, useNow } from "./context.tsx";

/** The repositories the Agent listed (spec 66.3): a table to search and scroll, never a run of names. */
export const Repositories = memo(function Repositories({ list }: { list: RepositoryList }) {
  const now = useNow();
  const [query, setQuery] = useState("");
  const shown = useMemo(() => searchRepositories(list.rows, query), [list, query]);
  const several = list.accounts.length > 1;
  const total = `${list.rows.length} ${list.rows.length === 1 ? "repository" : "repositories"}`;
  return (
    <section className="nz-repos" aria-label={total} data-repositories="">
      {list.rows.length >= SEARCH_REPOSITORIES_FROM && (
        <label className="nz-repos-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            className="nz-input"
            aria-label={`Search ${total}`}
            placeholder={`Search ${total}`}
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      )}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling box needs focus for keyboard scrolling. */}
      <div className="nz-repos-scroll" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">Repository</th>
              {several && (
                <th scope="col" className="nz-repos-account">
                  Account
                </th>
              )}
              <th scope="col" className="nz-repos-time">
                Updated
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const { owner, own } = nameParts(row.name);
              const at = row.updatedAt ? new Date(row.updatedAt) : null;
              const known = at && !Number.isNaN(at.getTime()) ? at : null;
              return (
                <tr key={`${row.account} ${row.name}`}>
                  <td title={several ? `${row.name} (${row.account})` : row.name}>
                    <span className="nz-repos-name">
                      <span className="nz-repos-text">
                        <span className="nz-repos-owner">{owner}</span>
                        {own}
                      </span>
                      {row.private && (
                        <span className="nz-repos-private" title="Private">
                          <Icon name="lock" label="Private" size={12} />
                        </span>
                      )}
                    </span>
                  </td>
                  {several && <td className="nz-repos-account">{row.account}</td>}
                  <td
                    className="nz-repos-time"
                    title={known ? `${pastTime(known, now)} · ${fullDate(known)}` : undefined}
                  >
                    {known ? shortPastTime(known, now) : ""}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {shown.length === 0 && <p className="nz-repos-none">Nothing matches.</p>}
      </div>
      {list.more && <p className="nz-repos-note">The newest 200 of each account are listed.</p>}
    </section>
  );
});
