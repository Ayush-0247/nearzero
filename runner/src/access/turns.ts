import type { CommandKind } from "@nearzero/shared";

/**
 * One command at a time for each app's files (spec 65.4). What a check has read has to be what is
 * then built and started, so on a server with "apps" nothing else changes an app's code or a
 * stack's folder meanwhile, whatever order the commands are sent in.
 */
export class Turns {
  readonly #last = new Map<string, Promise<void>>();

  /** Waits for every command before this one with the same keys; answers how to let go. */
  async take(keys: readonly string[], signal?: AbortSignal): Promise<() => void> {
    const own = [...new Set(keys)];
    if (own.length === 0) return () => {};
    let letGo = () => {};
    const done = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const before = own.map((key) => this.#last.get(key) ?? Promise.resolve());
    // Joined at once and all together, so two commands never wait for each other.
    const mine = Promise.all([...before, done]).then(() => {});
    for (const key of own) this.#last.set(key, mine);
    mine.then(() => {
      for (const key of own) if (this.#last.get(key) === mine) this.#last.delete(key);
    });
    const waiting = Promise.all(before);
    if (!signal) await waiting;
    else {
      let stop = () => {};
      const stopped = new Promise<never>((_, reject) => {
        stop = () => reject(signal.reason);
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
      try {
        await Promise.race([waiting, stopped]);
      } catch (error) {
        letGo();
        throw error;
      } finally {
        signal.removeEventListener("abort", stop);
      }
    }
    return letGo;
  }
}

/** The apps whose files a command reads or changes; none for the other commands. */
export function filesOf(kind: CommandKind, params: unknown): string[] {
  const given = params as {
    appKey?: string;
    project?: string;
    place?: { type?: string; project?: string };
    stacks?: string[];
  };
  switch (kind) {
    case "source.git":
    case "source.archive":
    case "app.build":
    case "workdir.remove":
      return given.appKey ? [given.appKey] : [];
    case "compose.prepare":
    case "compose.deploy":
    case "compose.down":
      return given.project ? [given.project] : [];
    case "data.send":
    case "data.receive":
      return given.place?.project ? [given.place.project] : [];
    case "data.measure":
    case "data.forget":
      return given.stacks ?? [];
    default:
      return [];
  }
}
