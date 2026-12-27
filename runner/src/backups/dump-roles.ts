/**
 * The roles a Postgres backup names (spec 53.3). A dump gives things their owners and grants but
 * doesn't make the roles, so loading it where one is missing stops. They are read from the dump
 * itself, on its way past, and made first: the live database may be down, or may have dropped a
 * role an older backup still names.
 *
 * awk picks the statements and keeps what follows the word before the names, once each (a dump
 * has one for every table); the names are read here, quotes and all. A table's rows are passed
 * over, whatever they look like. A line that only looks like such a statement (inside a stored
 * function) at worst adds a role that can't sign in.
 */

/** What awk puts before each piece of a statement that holds names. */
const MARK = "names ";

/** An awk program without a single quote in it, so it goes between single quotes in a script. */
export const NAMED_ROLES_AWK = String.raw`
function after(text, word,   parts, n, i, at, base, from, rest) {
  n = split(text, parts, "\"")
  base = 0
  from = 0
  for (i = 1; i <= n; i++) {
    if (i % 2 == 1) {
      at = 0
      rest = parts[i]
      while (index(rest, word) > 0) {
        at += index(rest, word) + length(word) - 1
        rest = substr(parts[i], at + 1)
        from = base + at
      }
    }
    base += length(parts[i]) + 1
  }
  return from > 0 ? substr(text, from + 1) : ""
}
function say(text) {
  if (text == "" || (text in said) || count >= 10000) return
  said[text] = 1
  count++
  print "${MARK}" substr(text, 1, 1000)
}
rows { if ($0 == "\\.") rows = 0; next }
/^COPY .* FROM stdin;$/ { rows = 1; next }
/^ALTER .* OWNER TO / { say(after($0, " OWNER TO ")) }
/^GRANT / { say(after($0, " TO ")) }
/^REVOKE / { say(after($0, " FROM ")) }
/^ALTER DEFAULT PRIVILEGES / {
  say(after($0, " FOR ROLE "))
  say(after($0, " TO "))
  say(after($0, " FROM "))
}
/^SET SESSION AUTHORIZATION / { say(substr($0, 27)) }
/^CREATE POLICY / {
  line = $0
  sub(/ (USING|WITH CHECK) \(.*/, "", line)
  say(after(line, " TO "))
}
/^CREATE USER MAPPING / {
  line = $0
  sub(/ SERVER .*/, "", line)
  say(after(line, " FOR "))
}
`;

/** Words that stand for a role without being one's name. */
const NOT_NAMES = new Set([
  "public",
  "none",
  "default",
  "current_user",
  "current_role",
  "session_user",
]);

/** A comma-separated list of names, quoted or not, at the start of the text. */
function namesIn(text: string): string[] {
  const names: string[] = [];
  const next =
    /\s*(?:"((?:[^"]|"")+)"|'((?:[^']|'')+)'|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*))\s*(,?)/y;
  for (;;) {
    const found = next.exec(text);
    if (!found) return names;
    const name =
      found[1]?.replaceAll('""', '"') ?? found[2]?.replaceAll("''", "'") ?? found[3]?.toLowerCase();
    // Postgres keeps the names that start with pg_ for itself and has those roles already.
    if (name && !NOT_NAMES.has(name) && !name.startsWith("pg_") && !name.includes("\ufffd")) {
      names.push(name);
    }
    if (!found[4]) return names;
  }
}

/** The roles in what the awk program printed, each in hex as rolesSql takes them. */
export function namedRoles(stdout: string): string[] {
  const names = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith(MARK)) continue;
    for (const name of namesIn(line.slice(MARK.length))) names.add(name);
  }
  return [...names]
    .map((name) => Buffer.from(name, "utf8").toString("hex"))
    .filter((hex) => hex.length <= 126)
    .sort();
}
