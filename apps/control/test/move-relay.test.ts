import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { MOVE_PART_BYTES } from "@nearzero/shared";
import { MoveRelay, moveRelay, PARTS_HELD } from "../src/project-moves/relay.ts";
import { createJoinToken, redeemJoinToken } from "../src/runners/credentials.ts";
import { createHarness, type Harness, setUpOwner } from "./support/harness.ts";
import { addServer } from "./support/projects.ts";

/**
 * Handing a copy from one server's runner to another's (spec 55.3): parts go in order, only a few
 * are held at a time, a repeated request changes nothing, a copy that is over is unknown to both
 * sides, and nobody but the two runners of a copy reaches it.
 */

const going = new AbortController().signal;
const bytes = (text: string) => new TextEncoder().encode(text);
const end = (parts: string[]) => ({
  parts: parts.length,
  sizeBytes: parts.join("").length,
  sha256: createHash("sha256").update(parts.join("")).digest("hex"),
});

describe("one copy", () => {
  function open() {
    const relay = new MoveRelay();
    const seen: number[] = [];
    const { id, close } = relay.open("a", "b", (progress) => seen.push(progress.readBytes));
    return { relay, id, close, seen, copy: relay.find(id, "a", "from") };
  }

  test("parts come out in order, then the end", async () => {
    const { copy, seen } = open();
    copy.put(0, bytes("one"), 10);
    copy.put(1, bytes("two"), 20);
    copy.finish(end(["one", "two"]));
    expect(await copy.take(0, going, 0)).toEqual({ part: bytes("one") });
    expect(await copy.take(1, going, 0)).toEqual({ part: bytes("two") });
    expect(await copy.take(2, going, 0)).toEqual({ end: end(["one", "two"]) });
    expect(seen).toEqual([10, 20]);
  });

  test("a repeated request changes nothing, and a wrong one is refused", async () => {
    const { copy, seen } = open();
    copy.put(0, bytes("one"), 10);
    copy.put(0, bytes("one"), 10);
    expect(seen).toEqual([10]);
    expect(() => copy.put(2, bytes("three"), 30)).toThrow("out of order");
    // The answer was lost on the way: the same part is there to ask for again.
    expect(await copy.take(0, going, 0)).toEqual({ part: bytes("one") });
    expect(await copy.take(0, going, 0)).toEqual({ part: bytes("one") });
    expect(() => copy.finish(end(["one", "two"]))).toThrow("doesn't match");
    copy.finish(end(["one"]));
    copy.finish(end(["one"]));
    expect(() => copy.put(1, bytes("two"), 20)).toThrow("out of order");
  });

  test("the sender waits while the receiver has yet to take the earlier parts", async () => {
    const { copy } = open();
    for (let n = 0; n < PARTS_HELD; n++) {
      expect(await copy.room(n, going, 0)).toBe(true);
      copy.put(n, bytes("x"), n);
    }
    expect(await copy.room(PARTS_HELD, going, 0)).toBe(false);
    expect(() => copy.put(PARTS_HELD, bytes("x"), 9)).toThrow("room");
    const room = copy.room(PARTS_HELD, going, 5_000);
    // Asking for part 1 is what says part 0 arrived.
    await copy.take(0, going, 0);
    await copy.take(1, going, 0);
    expect(await room).toBe(true);
  });

  test("the receiver waits for a part, and not for ever", async () => {
    const { copy } = open();
    expect(await copy.take(0, going, 5)).toBeNull();
    const waiting = copy.take(0, going, 5_000);
    copy.put(0, bytes("one"), 1);
    expect(await waiting).toEqual({ part: bytes("one") });
    const gone = new AbortController();
    const left = copy.take(1, gone.signal, 5_000);
    gone.abort();
    expect(await left).toBeNull();
  });

  test("closed, it ends whoever waits and is unknown afterwards", async () => {
    const { relay, copy, id, close } = open();
    const waiting = copy.take(0, going, 5_000);
    close();
    await expect(waiting).rejects.toThrow("over");
    expect(() => copy.put(0, bytes("one"), 1)).toThrow("over");
    expect(() => relay.find(id, "b", "to")).toThrow("no such copy");
  });
});

describe("over the runners' own connection", () => {
  let h: Harness;
  const tokens: Record<"old" | "new" | "other", string> = { old: "", new: "", other: "" };
  const ids: Record<"old" | "new" | "other", string> = { old: "", new: "", other: "" };

  beforeAll(async () => {
    h = await createHarness();
    const owner = await setUpOwner(h);
    for (const name of ["old", "new", "other"] as const) {
      ids[name] = await addServer(h, owner, name);
      const { token } = await createJoinToken(h.test.db, ids[name]);
      tokens[name] = (await redeemJoinToken(h.test.db, token)).credential;
    }
  }, 60_000);

  afterAll(async () => {
    h?.services.runners.stop();
    await h?.drop();
  });

  const ask = (
    who: keyof typeof tokens | null,
    method: string,
    path: string,
    body?: string | Uint8Array<ArrayBuffer>,
  ) =>
    h.app.fetch(
      new Request(`https://nearzero.test/api/v1/runner/data-moves/${path}`, {
        method,
        headers: {
          ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}),
          "x-nearzero-read": "12",
        },
        ...(body === undefined ? {} : { body }),
      }),
      { peerAddress: "203.0.113.9" },
    );

  test("only the sender sends, only the receiver receives, and nobody else is told of it", async () => {
    const copy = moveRelay(h.services).open(ids.old, ids.new);
    try {
      expect((await ask(null, "GET", `${copy.id}/room/0`)).status).toBe(401);
      expect((await ask("other", "GET", `${copy.id}/room/0`)).status).toBe(404);
      expect((await ask("new", "GET", `${copy.id}/room/0`)).status).toBe(404);
      expect((await ask("new", "PUT", `${copy.id}/parts/0`, "one")).status).toBe(404);
      expect((await ask("old", "GET", `${copy.id}/room/0`)).status).toBe(204);
      expect((await ask("old", "PUT", `${copy.id}/parts/0`, "one")).status).toBe(204);
      expect((await ask("old", "GET", `${copy.id}/parts/0`)).status).toBe(404);
      expect((await ask("other", "GET", `${copy.id}/parts/0`)).status).toBe(404);
      const part = await ask("new", "GET", `${copy.id}/parts/0`);
      expect(part.headers.get("x-nearzero-part-bytes")).toBe("3");
      expect(part.headers.get("cache-control")).toBe("no-store");
      expect(await part.text()).toBe("one");
      expect(
        (await ask("new", "POST", `${copy.id}/end`, JSON.stringify(end(["one"])))).status,
      ).toBe(404);
      expect((await ask("old", "POST", `${copy.id}/end`, "{}")).status).toBe(400);
      expect(
        (await ask("old", "POST", `${copy.id}/end`, JSON.stringify(end(["one"])))).status,
      ).toBe(204);
      expect(await (await ask("new", "GET", `${copy.id}/parts/1`)).json()).toEqual(end(["one"]));
    } finally {
      copy.close();
    }
    expect((await ask("new", "GET", `${copy.id}/parts/1`)).status).toBe(404);
  });

  test("a whole part passes the body limit, and a larger one doesn't", async () => {
    const copy = moveRelay(h.services).open(ids.old, ids.new);
    try {
      const whole = new Uint8Array(MOVE_PART_BYTES).fill(7);
      expect((await ask("old", "PUT", `${copy.id}/parts/0`, whole)).status).toBe(204);
      const part = await ask("new", "GET", `${copy.id}/parts/0`);
      expect((await part.arrayBuffer()).byteLength).toBe(MOVE_PART_BYTES);
      const larger = new Uint8Array(MOVE_PART_BYTES + 1);
      expect((await ask("old", "PUT", `${copy.id}/parts/1`, larger)).status).toBe(413);
    } finally {
      copy.close();
    }
  });
});
