import { lstat, readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";
import {
  type Alias,
  type Document,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  type Node,
  parseAllDocuments,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";
import { isInside, resolvePath } from "../sources/links.ts";

/**
 * The Compose files of a stack as Docker Compose reads them on a server with "apps" (spec 65.4).
 *
 * Compose opens the files `include`, `extends`, `label_file` and, before version 5, `env_file` name
 * before it says anything about them, and its errors quote what it found, so a path in there could
 * be used to read any file of the server. Each file is therefore read here first and written out again in one plain form, with
 * those paths made absolute, and Compose is given only that: what was checked is what it reads,
 * however either of them takes an odd piece of YAML.
 */

const MAX_FILES = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
/** The two tags Compose has: a setting an earlier file gave is dropped, or replaced whole. */
const COMPOSE_TAGS = new Set(["!reset", "!override"]);

export class ComposeFileError extends Error {}

type Value = Node | null | undefined;

interface State {
  /** Everything Compose may read lies in here; nothing on the server but the runner writes it. */
  root: string;
  done: Set<string>;
}

// ---- Writing a parsed file out again

class Writer {
  #out: string[] = [];
  #size = 0;
  readonly #document: Document;

  constructor(document: Document) {
    this.#document = document;
  }

  text(): string {
    return this.#out.join("");
  }

  #put(text: string): void {
    this.#size += text.length;
    if (this.#size > MAX_OUTPUT) throw new ComposeFileError("The Compose file is too large.");
    this.#out.push(text);
  }

  target(node: Value): Value {
    let current = node;
    for (let hops = 0; isAlias(current); hops++) {
      if (hops > 50) throw new ComposeFileError("The Compose file refers to itself.");
      current = (current as Alias).resolve(this.#document) as Value;
      if (!current) throw new ComposeFileError("The Compose file uses an alias it doesn't define.");
    }
    return current;
  }

  /** A map's entries with `<<` merged in, as YAML has it: its own keys win, then earlier maps. */
  entries(map: YAMLMap, depth: number): Map<string, Value> {
    if (depth > 100) throw new ComposeFileError("The Compose file is nested too deeply.");
    const own = new Map<string, Value>();
    const merged: YAMLMap[] = [];
    for (const pair of map.items) {
      if (!isPair(pair)) continue;
      const key = this.target(pair.key as Value);
      const value = pair.value as Value;
      if (isScalar(key) && key.value === "<<" && (!key.type || key.type === "PLAIN")) {
        const from = this.target(value);
        for (const item of isSeq(from) ? from.items : [from]) {
          const given = this.target(item as Value);
          if (!isMap(given)) throw new ComposeFileError("The Compose file merges something odd.");
          merged.push(given);
        }
        continue;
      }
      if (!isScalar(key)) throw new ComposeFileError("The Compose file has a key that isn't text.");
      const name = key.value === null ? "" : String(key.source ?? key.value);
      if (own.has(name)) throw new ComposeFileError(`The Compose file has ${name} twice.`);
      own.set(name, value);
    }
    for (const map of merged) {
      for (const [name, value] of this.entries(map, depth + 1)) {
        if (!own.has(name)) own.set(name, value);
      }
    }
    return own;
  }

  write(value: Value, depth = 0): void {
    if (depth > 100) throw new ComposeFileError("The Compose file is nested too deeply.");
    const node = this.target(value);
    if (node?.tag && COMPOSE_TAGS.has(node.tag)) this.#put(`${node.tag} `);
    if (!node || node.tag === "!reset") {
      // After !reset Compose drops the setting, whatever is written there.
      this.#put("null");
    } else if (isMap(node)) {
      this.#put("{");
      let first = true;
      for (const [name, item] of this.entries(node, depth)) {
        this.#put(`${first ? "" : ","}${JSON.stringify(name)}: `);
        first = false;
        this.write(item, depth + 1);
      }
      this.#put("}");
    } else if (isSeq(node)) {
      this.#put("[");
      node.items.forEach((item, index) => {
        if (index > 0) this.#put(",");
        this.write(item as Value, depth + 1);
      });
      this.#put("]");
    } else if (isScalar(node)) {
      this.#put(scalarText(node));
    } else {
      throw new ComposeFileError("The Compose file has something odd in it.");
    }
  }
}

function scalarText(scalar: Scalar): string {
  if (scalar.value === null || scalar.value === undefined) return "null";
  if (typeof scalar.value === "string") return JSON.stringify(scalar.value);
  // A number or true/false as it was written: 0644 means something else to each reader.
  const source = scalar.source ?? String(scalar.value);
  return /^[\w.+-]+$/.test(source) ? source : JSON.stringify(source);
}

// ---- The files it names

function literal(value: string, what: string): string {
  if (value.includes("$")) {
    throw new ComposeFileError(
      `${what} has a variable in its path (${value}). On a server that only lets Nearzero manage apps, write the path itself there.`,
    );
  }
  return value;
}

async function placeInside(state: State, base: string, path: string, what: string) {
  const given = literal(path, what);
  const full = isAbsolute(given) ? posix.normalize(given) : posix.join(base, given);
  const real = isInside(state.root, full) ? await resolvePath(full) : null;
  if (!real || !isInside(state.root, real)) {
    throw new ComposeFileError(`${what} is ${path}, which isn't one of the stack's own files.`);
  }
  return { full, real };
}

function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

interface Includes {
  path: string[];
  project_directory: string;
  env_file: string[];
}

async function includesOf(state: State, value: unknown, base: string): Promise<Includes[]> {
  const out: Includes[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const given: Record<string, unknown> =
      typeof entry === "string" ? { path: entry } : ((entry ?? {}) as Record<string, unknown>);
    const paths = texts(given.path);
    if (paths.length === 0) throw new ComposeFileError("The Compose file includes nothing.");
    const files: string[] = [];
    for (const path of paths)
      files.push((await placeInside(state, base, path, "An included file")).full);
    const directory =
      typeof given.project_directory === "string" && given.project_directory !== ""
        ? (await placeInside(state, base, given.project_directory, "An included file's folder"))
            .full
        : posix.dirname(files[0] as string);
    const envFiles: string[] = [];
    for (const path of texts(given.env_file)) {
      if (path === "/dev/null") envFiles.push(path);
      else
        envFiles.push((await placeInside(state, base, path, "An included file's env file")).full);
    }
    if (envFiles.length === 0) {
      const usual = await placeInside(state, directory, ".env", "An included file's env file");
      const there = await stat(usual.real).catch(() => null);
      envFiles.push(there?.isFile() ? usual.full : "/dev/null");
    }
    for (const file of files) await rewrite(state, file, directory);
    out.push({ path: files, project_directory: directory, env_file: envFiles });
  }
  return out;
}

/**
 * One file in its plain form. `base` is where its relative paths start: the project's folder for
 * the stack's own files, the included project's or the extended file's for the others.
 */
async function plain(state: State, text: string, base: string): Promise<string> {
  const documents = parseAllDocuments(text, { merge: false, uniqueKeys: false, version: "1.2" });
  const out: string[] = [];
  for (const document of Array.isArray(documents) ? documents : []) {
    if (document.errors.length > 0) {
      throw new ComposeFileError(
        `The Compose file can't be read: ${document.errors[0]?.message.split("\n")[0] ?? "it isn't YAML"}`,
      );
    }
    const writer = new Writer(document);
    const top = writer.target(document.contents as Value);
    if (!top) continue;
    if (!isMap(top)) throw new ComposeFileError("The Compose file isn't a list of settings.");
    const settings = writer.entries(top, 0);
    const include = settings.get("include");
    if (include) {
      const reader = new Writer(document);
      reader.write(include);
      const found = await includesOf(state, asJson(reader.text()), base);
      settings.set("include", document.createNode(found) as Value);
    }
    const services = writer.target(settings.get("services"));
    if (isMap(services)) {
      const all = writer.entries(services, 1);
      for (const [name, value] of all) {
        const service = writer.target(value);
        if (!isMap(service)) continue;
        const entries = writer.entries(service, 2);
        const labels = writer.target(entries.get("label_file"));
        if (labels && labels.tag !== "!reset") {
          const files: string[] = [];
          for (const item of isSeq(labels) ? labels.items : [labels]) {
            const file = writer.target(item as Value);
            if (!isScalar(file)) throw new ComposeFileError("A label file isn't a path.");
            if (file.value === null || file.value === "") continue;
            files.push((await placeInside(state, base, String(file.value), "A label file")).full);
          }
          const node = document.createNode(files) as Node;
          if (labels.tag && COMPOSE_TAGS.has(labels.tag)) node.tag = labels.tag;
          entries.set("label_file", node);
        }
        const variables = writer.target(entries.get("env_file"));
        if (variables && variables.tag !== "!reset") {
          const node = document.createNode([]) as YAMLSeq;
          for (const item of isSeq(variables) ? variables.items : [variables]) {
            const entry = writer.target(item as Value);
            // An entry is a path, or a map with the path and how to read the file.
            const settings = isMap(entry) ? writer.entries(entry, 4) : null;
            const file = settings ? writer.target(settings.get("path")) : entry;
            if (!isScalar(file)) throw new ComposeFileError("An env file isn't a path.");
            if (file.value === null || file.value === "") continue;
            const { full } = await placeInside(state, base, String(file.value), "An env file");
            const path = document.createNode(full) as Node;
            if (settings) settings.set("path", path);
            node.items.push(settings && isMap(entry) ? mapNode(document, settings, entry) : path);
          }
          if (variables.tag && COMPOSE_TAGS.has(variables.tag)) node.tag = variables.tag;
          entries.set("env_file", node);
        }
        const extended = writer.target(entries.get("extends"));
        const given = isMap(extended) ? writer.entries(extended, 3) : null;
        const file = given ? writer.target(given.get("file")) : null;
        if (given && isMap(extended) && isScalar(file) && file.value !== null) {
          const place = await placeInside(state, base, String(file.value), "An extended file");
          await rewrite(state, place.full, posix.dirname(place.full));
          given.set("file", document.createNode(place.full) as Value);
          entries.set("extends", mapNode(document, given, extended));
        }
        all.set(name, mapNode(document, entries, service));
      }
      settings.set("services", mapNode(document, all, services));
    }
    writer.write(mapNode(document, settings, top));
    out.push(writer.text());
  }
  return `${out.join("\n---\n")}\n`;
}

/** The plain form is JSON as long as it has no tags and no odd numbers, which `include` never has. */
function asJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ComposeFileError("The Compose file's include can't be read.");
  }
}

function mapNode(document: Document, entries: Map<string, Value>, from: YAMLMap): Value {
  const node = document.createNode({}) as YAMLMap;
  if (from.tag && COMPOSE_TAGS.has(from.tag)) node.tag = from.tag;
  for (const [name, value] of entries) node.items.push(document.createPair(name, value ?? null));
  return node;
}

/** Rewrites an included or extended file where it is, once: the folder is the runner's own copy. */
async function rewrite(state: State, path: string, base: string): Promise<void> {
  const real = await resolvePath(path);
  if (!real || !isInside(state.root, real)) {
    throw new ComposeFileError("An included file isn't one of the stack's own files.");
  }
  if (state.done.has(real)) return;
  if (state.done.size >= MAX_FILES) {
    throw new ComposeFileError("The Compose file includes too many files.");
  }
  state.done.add(real);
  const info = await lstat(real).catch(() => null);
  if (!info?.isFile()) {
    throw new ComposeFileError(`There is no file ${path.slice(state.root.length + 1)} to include.`);
  }
  if (info.size > MAX_FILE_BYTES) throw new ComposeFileError("An included file is too large.");
  await writeFile(real, await plain(state, await readFile(real, "utf8"), base));
}

/**
 * The stack's own files in their plain form, with every file they include or extend checked and
 * rewritten too. `root` is the private copy of the stack's files, `directory` the project's
 * folder in it.
 */
export async function plainComposeFiles(
  files: readonly string[],
  root: string,
  directory: string,
): Promise<string[]> {
  const state: State = { root, done: new Set() };
  const out: string[] = [];
  for (const text of files) out.push(await plain(state, text, join(root, directory)));
  return out;
}
