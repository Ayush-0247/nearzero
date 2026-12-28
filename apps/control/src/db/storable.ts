/**
 * What PostgreSQL can't keep (spec 63.8): a zero byte in any text, and half of a character pair
 * ("\ud83d" without its other half) in JSON. A person's request that holds one is refused in
 * words; what a program printed is kept without it, so a log or an answer never gets lost over it.
 */

const HALF_CHARACTER = /\p{Surrogate}/u;

/** A program's output as text the database can keep. */
export function storable(text: string): string {
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
}

/** A value as JSON the database can keep. */
export function storableJson(value: unknown): string {
  const json = JSON.stringify(value);
  // Almost always: nothing in it is written as an escape that could be one of the two.
  if (!/\\u(?:0000|d[89a-f])/i.test(json ?? "")) return json;
  return JSON.stringify(value, (_key, inner) =>
    typeof inner === "string"
      ? storable(inner).replace(new RegExp(HALF_CHARACTER, "gu"), "\ufffd")
      : inner,
  );
}

/** Where a request holds a character that can't be kept: the path to it, "" for the whole, or null. */
export function unstorablePath(value: unknown, path = ""): string | null {
  if (typeof value === "string") {
    return value.includes("\0") || HALF_CHARACTER.test(value) ? path : null;
  }
  if (value === null || typeof value !== "object") return null;
  for (const [key, inner] of Object.entries(value)) {
    const at = path === "" ? key : `${path}.${key}`;
    if (key.includes("\0") || HALF_CHARACTER.test(key)) return path;
    const found = unstorablePath(inner, at);
    if (found !== null) return found;
  }
  return null;
}
