/**
 * Restarting a server from Nearzero (spec 46.7): how a restart goes or went, as the console shows
 * it, and the words for it. The control plane reads these too, so the API's refusals and the
 * console say the same.
 */

export const SERVER_RESTART_STEPS = ["stopping", "waiting", "checking"] as const;
/** Restarting it, waiting for it to come back, checking that its services run. */
export type ServerRestartStep = (typeof SERVER_RESTART_STEPS)[number];

/** A server's last restart from Nearzero, as its reader may see it. */
export interface ServerRestartView {
  state: "restarting" | "done" | "failed";
  /** Where a restart that is going is; null once it ended. */
  step: ServerRestartStep | null;
  at: string;
  finishedAt: string | null;
  /** How many of the reader's services ran before it. */
  services: number;
  /** How many other containers did, that Nearzero didn't create; only who may restart it knows. */
  others: number;
  /** What ran before it and isn't back up now: the reader's services, then other containers. */
  down: string[];
  /** Why it failed, in words that follow "Couldn't restart <server>: "; null otherwise. */
  error: string | null;
  /** It was restarted and hasn't come back. */
  away: boolean;
}

/** What a server's restart stops and starts again, before anyone asks for it (spec 46.7). */
export interface ServerRestartPlan {
  /** The reader's services that run there now. */
  services: string[];
  /** Containers that run there and that Nearzero didn't create. */
  others: string[];
}

/** "Shop API", "Shop API and Web", "Shop API, Web and 4 more". */
export function namesInShort(names: readonly string[], shown = 6): string {
  const first = names.length <= shown ? names : names.slice(0, shown - 1);
  const more = names.length - first.length;
  if (more > 0) return `${first.join(", ")} and ${more} more`;
  return first.length < 2
    ? (first[0] ?? "")
    : `${first.slice(0, -1).join(", ")} and ${first[first.length - 1]}`;
}

/** "Its service is", "Its 2 services and 1 other container are", "Its container is". */
function ran(services: number, others: number): string {
  const kinds = [
    ...(services > 0 ? [[services, "service"] as const] : []),
    ...(others > 0 ? [[others, services > 0 ? "other container" : "container"] as const] : []),
  ];
  if (kinds.length === 1 && kinds[0]?.[0] === 1) return `Its ${kinds[0][1]} is`;
  return `Its ${kinds.map(([n, word]) => `${n} ${word}${n === 1 ? "" : "s"}`).join(" and ")} are`;
}

/** "Shop API isn't", "Shop API and 2 more aren't". */
function who(names: readonly string[]): string {
  const more = names.length - 1;
  return more > 0 ? `${names[0]} and ${more} more aren't` : `${names[0]} isn't`;
}

export const SERVER_RESTART_TEXT = {
  button: "Restart",
  cardButton: "Restart to finish updates",
  /** The badge of a server while it restarts. */
  label: "Restarting",
  heading: (server: string) => `Restart ${server}?`,
  body: "The server and every service on it restart, which takes a minute or two. Nearzero then starts again everything that was running, and checks that it runs.",
  /** The names in the dialog, and what they mean. */
  plan: "Stops and starts again",
  planServices: "Services",
  planOthers: "Other containers",
  elsewhere: (count: number) =>
    `${count} ${count === 1 ? "service" : "services"} in other workspaces`,
  planTip:
    "Other containers are ones on this server that Nearzero didn't create. Programs that run outside Docker come back only if the server is set to start them.",
  step: (server: string, step: ServerRestartStep | null) =>
    step === "waiting"
      ? `Waiting for ${server} to come back…`
      : step === "checking"
        ? "Checking that its services are running…"
        : `Restarting ${server}…`,
  done: (server: string, services: number, others = 0) =>
    services + others === 0
      ? `${server} restarted.`
      : `${server} restarted. ${ran(services, others)} running.`,
  down: (server: string, names: readonly string[]) =>
    `${server} restarted, but ${who(names)} back up.`,
  away: (server: string) =>
    `${server} hasn't come back after its restart. Check it in your provider's console.`,
  failedTitle: (server: string) => `Couldn't restart ${server}`,
  failed: (server: string, reason: string) => `Couldn't restart ${server}: ${reason}`,

  // ---- Refusals (409)
  notSetUp: (server: string) => `Set up ${server} first: it can be restarted once it's ready.`,
  already: (server: string) => `${server} is already restarting.`,
  offline: (server: string) =>
    `${server} isn't connected to Nearzero, so it can't be restarted from here. Restart it in your provider's console.`,
  /** `work` is "a deploy", "a backup", "the daily Docker cleanup"… */
  work: (server: string, work: string) =>
    `${work.charAt(0).toUpperCase()}${work.slice(1)} is running on ${server}. Try again when it ends.`,
  /** Setup, Update now or a delete asked for while the server restarts. */
  busy: (server: string) => `${server} is restarting. Try again when it is back.`,
  runnerUpdating: (server: string) =>
    `${server}'s runner is being updated. Try again when it ends.`,
  /** A deploy's log while it waits. */
  deployWaits: (server: string) =>
    `Queued: ${server} is restarting. This deploy starts when it is back.`,

  // ---- Why a restart failed, after "Couldn't restart <server>: "
  lostRunner: "its runner isn't connected.",
  stillBusy: "something is still running on it. Try again when it ends.",
  noInit:
    "it has no init system, so nothing would start its apps again. Restart it in your provider's console, then run setup again.",
  dockerNotAtBoot:
    "Docker isn't set to start with the server and Nearzero couldn't change that, so its apps would stay down.",
  runnerNotAtBoot:
    "Nearzero's runner isn't set to start with the server and Nearzero couldn't change that. Run setup again, then restart it.",
  notRestarted:
    "it was asked to restart and is still running. Try again, or restart it in your provider's console.",
  stalled: "Nearzero stopped in the middle of it.",
} as const;

/** What a server's card and Security tab say of a restart that ended badly, or null (46.7). */
export function restartProblem(
  server: string,
  restart: ServerRestartView | null | undefined,
): string | null {
  if (!restart || restart.state === "restarting") return null;
  if (restart.away) return SERVER_RESTART_TEXT.away(server);
  if (restart.down.length > 0) return SERVER_RESTART_TEXT.down(server, restart.down);
  return null;
}
