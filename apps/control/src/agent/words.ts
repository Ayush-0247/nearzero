import type { AgentFormAnswer, FormRequest } from "@nearzero/shared";
import { hasGitUrl, isOwnRequest, projectNameFromWords, repositoryLink } from "./flows/parse.ts";
import { matchByName } from "./resolve.ts";

/**
 * A message typed while a form waits is the answer to it when it reads as one (62.1): "the
 * second one", "main", a repository's link, a new project's name. Anything else moves the chat
 * on, as before. What the person confirms (a delete, a command, a rollback) and what they enter
 * in a secure form is never read out of a message.
 */

type Picker = Extract<FormRequest, { kind: "picker" }>;
type Option = Picker["options"][number];

const LONGEST_ANSWER = 300;
const LONGEST_OWN_WORDS = 1_000;

/** More than this many options are a list with search, whose order says nothing. */
const MOST_BUTTONS = 8;

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];

/** "use the main branch please" → "main": the words around a choice. */
const AROUND =
  /\b(?:please|pls|thanks|use|using|pick|choose|select|take|go\s+with|let'?s|i(?:'d)?|want|would|like|prefer|the|that|this|my|our|one|it|to|in|on|with|into|for|put|deploy|from)\b/gi;
const NOUNS =
  /\b(?:servers?|branch(?:es)?|projects?|repos?|repositor(?:y|ies)|accounts?|organi[sz]ations?|orgs?|providers?|services?|options?)\b/gi;

const NO_ACCOUNT =
  /\b(?:no\s+need|don'?t|do\s+not|not|without|skip|public|no\s+(?:git|github|gitlab|accounts?|providers?))\b/i;

/** Not a bare "no", "later" or "not now": those may mean the deploy, and it would start. */
const SKIP_VARIABLES =
  /^(?:skip(?:\s+(?:it|them|this|that|variables))?|(?:just\s+)?deploy(?:\s+it)?(?:\s+(?:anyway|now|without(?:\s+(?:them|variables|it|any))?))?|without\s+(?:them|variables|any)|no\s+variables|none(?:\s+needed)?|go\s+ahead|go\s+on|continue)$/i;

function plain(text: string): string {
  return text
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .replace(/[\s.!,]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The names an option goes by: its label, without what's in brackets, its repository, its account. */
function namesOf(option: Option): string[] {
  const names = [option.label, option.label.replace(/\s*\([^)]*\)\s*$/, "")];
  // "Use prod-1" goes by the server's name too.
  names.push(option.label.replace(/^Use (?!a )/, ""));
  if (option.label.includes("/")) names.push(option.label.split("/").pop()?.trim() ?? "");
  const account = /^Connected as (.+)$/.exec(option.description ?? "")?.[1];
  if (account) names.push(account);
  if (option.description === "Default branch") names.push("default");
  return [...new Set(names.filter((name) => name !== ""))];
}

function chosenOption(options: Option[], text: string): Option | null {
  // A button that leaves the page isn't chosen by typing its name.
  const pickable = options.filter((option) => !option.href);
  // One entry per name, so a typo in an account's name is read past like one in its label.
  const items = pickable.flatMap((option) =>
    namesOf(option).map((name) => ({ id: option.value, name, option })),
  );
  const said = plain(text);
  const bare = plain(said.replace(AROUND, " "));
  const barest = plain(bare.replace(NOUNS, " "));
  for (const words of new Set([said, bare, barest])) {
    if (words === "") continue;
    const match = matchByName(items, words);
    if (match.kind === "none") continue;
    const found = new Set(
      (match.kind === "one" ? [match.item] : match.items).map((item) => item.option),
    );
    if (found.size === 1) return [...found][0] as Option;
  }
  return null;
}

/** "2", "the second one", "last": only for answers shown side by side, in this order. */
function chosenByPlace(options: Option[], text: string): Option | null {
  if (options.length > MOST_BUTTONS) return null;
  const said = plain(text).toLowerCase();
  const word = plain(said.replace(AROUND, " ").replace(NOUNS, " "));
  const at = /^\d$/.test(said)
    ? Number(said) - 1
    : word === "last"
      ? options.length - 1
      : ORDINALS.indexOf(word);
  const option = options[at];
  // A button that leaves the page isn't pressed by a message.
  return option && !option.href ? option : null;
}

const chose = (option: Option): AgentFormAnswer => ({
  outcome: "chosen",
  option: option.value,
  label: option.label,
});

function pickerAnswer(form: Picker, text: string): AgentFormAnswer | null {
  if (form.purpose === "confirm") return null;
  if (form.purpose === "choice") {
    const option = chosenOption(form.options, text) ?? chosenByPlace(form.options, text);
    if (option) return chose(option);
    // The Agent's own question takes any answer.
    return text.length <= LONGEST_OWN_WORDS ? { outcome: "typed", text } : null;
  }
  if (text.length > LONGEST_ANSWER || text.includes("\n")) return null;
  const source =
    form.purpose === "provider" || form.purpose === "repository" || form.purpose === "access";
  if (source && hasGitUrl(text)) {
    return repositoryLink(text) ? { outcome: "typed", text } : null;
  }
  // The words before the option: "new project called shop" isn't an existing "shop project".
  if (form.purpose === "project") {
    const option = chosenOption(form.options, text) ?? chosenByPlace(form.options, text);
    if (option && !/\bnew\b/i.test(text)) return chose(option);
    if (/^(?:(?:a|the)\s+)?new\s+(?:project|one)$/i.test(plain(text))) {
      const name = form.input?.suggestion;
      if (name) return { outcome: "typed", text: name };
      const fresh = form.options.find((item) => item.value.startsWith("new"));
      return fresh ? chose(fresh) : null;
    }
    const name = projectNameFromWords(text);
    return name ? { outcome: "typed", text: name } : null;
  }
  if (form.purpose === "provider" && NO_ACCOUNT.test(text) && !/\?\s*$/.test(text)) {
    return { outcome: "typed", text };
  }
  const option = chosenOption(form.options, text) ?? chosenByPlace(form.options, text);
  if (option) return chose(option);
  if (isOwnRequest(text)) return null;
  if (form.purpose === "repository") {
    const name = plain(plain(text).replace(AROUND, " ").replace(NOUNS, " "));
    if (/^[\w.-]+\/[\w./-]+$/.test(name)) return { outcome: "typed", text: name };
  }
  return null;
}

/** The answer a message gives to the form that waits, or null when it isn't one. */
export function answerFromWords(form: FormRequest, said: string): AgentFormAnswer | null {
  const text = said.trim();
  if (text === "" || text.includes("```")) return null;
  switch (form.kind) {
    case "picker":
      return pickerAnswer(form, text);
    case "project_name": {
      const name = projectNameFromWords(text);
      return name ? { outcome: "named", name } : null;
    }
    case "variables":
      return SKIP_VARIABLES.test(plain(text)) ? { outcome: "skipped" } : null;
    default:
      return null;
  }
}
