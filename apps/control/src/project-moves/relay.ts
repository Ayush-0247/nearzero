import { randomUUID } from "node:crypto";
import { AppError, MOVE_PART_BYTES, type MoveEnd, moveEndSchema } from "@nearzero/shared";
import { Hono } from "hono";
import type { AppEnv } from "../http/context.ts";
import { verifyCredential } from "../runners/credentials.ts";
import { targetOf } from "../runners/hub.ts";
import type { ControlServices } from "../services.ts";

/**
 * Hands a service's data from one server's runner to another's (spec 55.3). Servers never talk
 * to each other, so the parts of a copy pass through here, in memory only: a few at a time, each
 * let go as soon as the receiver asks for the next one. Only the two runners of a copy reach it,
 * each with its own credential. After a restart of Nearzero a copy is unknown (404), both runners
 * stop, and the move copies that piece again.
 */

/** Parts held for one copy: enough for one to be on its way while the next is read. */
export const PARTS_HELD = 3;
/** How long a request waits for the other side before it is answered "not yet". */
const WAIT_MS = 20_000;

export interface TransferProgress {
  /** Bytes read from the volume so far, before compression. */
  readBytes: number;
  sentBytes: number;
}

class Transfer {
  readonly id = randomUUID();
  readonly #parts = new Map<number, Uint8Array>();
  #next = 0;
  #end: MoveEnd | null = null;
  #closed = false;
  readonly #waiting = new Set<() => void>();
  readonly progress: TransferProgress = { readBytes: 0, sentBytes: 0 };

  constructor(
    readonly from: string,
    readonly to: string,
    private readonly onProgress: (progress: TransferProgress) => void,
  ) {}

  #changed(): void {
    for (const wake of [...this.#waiting]) wake();
  }

  /** Until something changed, the wait is over, or the caller went away. */
  async #wait(until: number, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#waiting.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, until - Date.now()));
      this.#waiting.add(done);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }

  #open(): void {
    if (this.#closed) throw new AppError("not_found", "This copy is over.");
  }

  /** Whether part `n` can be sent now; false after a while of waiting for the receiver. */
  async room(n: number, signal: AbortSignal, waitMs = WAIT_MS): Promise<boolean> {
    const until = Date.now() + waitMs;
    for (;;) {
      this.#open();
      if (n < this.#next || this.#parts.size < PARTS_HELD) return true;
      if (Date.now() >= until || signal.aborted) return false;
      await this.#wait(until, signal);
    }
  }

  put(n: number, bytes: Uint8Array, readBytes: number): void {
    this.#open();
    // The same part again, after its answer was lost on the way.
    if (n < this.#next) return;
    if (n > this.#next || this.#end) throw new AppError("conflict", "That part is out of order.");
    if (this.#parts.size >= PARTS_HELD) throw new AppError("rate_limited", "Wait for room first.");
    this.#parts.set(n, bytes);
    this.#next = n + 1;
    this.progress.sentBytes += bytes.length;
    this.progress.readBytes = Math.max(this.progress.readBytes, readBytes);
    this.onProgress(this.progress);
    this.#changed();
  }

  finish(end: MoveEnd): void {
    this.#open();
    if (this.#end?.sha256 === end.sha256) return;
    if (this.#end || end.parts !== this.#next) {
      throw new AppError("conflict", "The end doesn't match the parts that came.");
    }
    this.#end = end;
    this.#changed();
  }

  /** Part `n`, the end, or null when neither came in time. Asking for `n` lets go of the rest. */
  async take(
    n: number,
    signal: AbortSignal,
    waitMs = WAIT_MS,
  ): Promise<{ part: Uint8Array } | { end: MoveEnd } | null> {
    const until = Date.now() + waitMs;
    for (;;) {
      this.#open();
      let freed = false;
      for (const held of [...this.#parts.keys()]) {
        if (held < n) freed = this.#parts.delete(held) || freed;
      }
      if (freed) this.#changed();
      const part = this.#parts.get(n);
      if (part) return { part };
      if (this.#end && n >= this.#end.parts) return { end: this.#end };
      if (Date.now() >= until || signal.aborted) return null;
      await this.#wait(until, signal);
    }
  }

  close(): void {
    this.#closed = true;
    this.#parts.clear();
    this.#changed();
  }
}

export class MoveRelay {
  readonly #transfers = new Map<string, Transfer>();

  /** Opens a copy from one server to another; `close` ends it and frees what it holds. */
  open(
    from: string,
    to: string,
    onProgress: (progress: TransferProgress) => void = () => {},
  ): { id: string; close(): void } {
    const transfer = new Transfer(from, to, onProgress);
    this.#transfers.set(transfer.id, transfer);
    return {
      id: transfer.id,
      close: () => {
        this.#transfers.delete(transfer.id);
        transfer.close();
      },
    };
  }

  find(id: string, target: string, side: "from" | "to"): Transfer {
    const transfer = this.#transfers.get(id);
    if (!transfer || transfer[side] !== target) {
      throw new AppError("not_found", "There's no such copy for this server.");
    }
    return transfer;
  }
}

const relays = new WeakMap<ControlServices["runners"], MoveRelay>();

/** This process's relay; one per hub, which is one per process. */
export function moveRelay(services: Pick<ControlServices, "runners">): MoveRelay {
  let relay = relays.get(services.runners);
  if (!relay) {
    relay = new MoveRelay();
    relays.set(services.runners, relay);
  }
  return relay;
}

/** A part's own upload path, which takes more than the usual body limit. */
export const MOVE_PART_PATH = /^\/api\/v1\/runner\/data-moves\/[0-9a-f-]{36}\/parts\/\d{1,9}$/;

function partNumber(value: string): number {
  if (!/^\d{1,9}$/.test(value)) throw new AppError("invalid_request", "That isn't a part number.");
  return Number(value);
}

export function runnerMoveRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const relay = moveRelay(services);

  /** The server whose runner asks; its credential is the only thing that opens these routes. */
  async function askingTarget(header: string | undefined): Promise<string> {
    const credential = /^Bearer\s+(\S{10,512})$/i.exec(header ?? "")?.[1];
    const runner = credential ? await verifyCredential(services.db, credential) : null;
    if (!runner) throw new AppError("unauthenticated", "This runner's credential isn't accepted.");
    return targetOf(runner.serverId);
  }

  app.get("/runner/data-moves/:id/room/:part", async (c) => {
    const target = await askingTarget(c.req.header("authorization"));
    const transfer = relay.find(c.req.param("id"), target, "from");
    const room = await transfer.room(partNumber(c.req.param("part")), c.req.raw.signal);
    return room ? c.body(null, 204) : c.json({ wait: true }, 202);
  });

  app.put("/runner/data-moves/:id/parts/:part", async (c) => {
    const target = await askingTarget(c.req.header("authorization"));
    const transfer = relay.find(c.req.param("id"), target, "from");
    const part = partNumber(c.req.param("part"));
    if (Number(c.req.header("content-length") ?? 0) > MOVE_PART_BYTES) {
      throw new AppError("payload_too_large", "A part is at most 8 MB.");
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > MOVE_PART_BYTES) {
      throw new AppError("payload_too_large", "A part is at most 8 MB.");
    }
    const read = Number(c.req.header("x-nearzero-read") ?? 0);
    transfer.put(part, bytes, Number.isSafeInteger(read) && read > 0 ? read : 0);
    return c.body(null, 204);
  });

  app.post("/runner/data-moves/:id/end", async (c) => {
    const target = await askingTarget(c.req.header("authorization"));
    const transfer = relay.find(c.req.param("id"), target, "from");
    const parsed = moveEndSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("invalid_request", "That isn't the end of a copy.");
    transfer.finish(parsed.data);
    return c.body(null, 204);
  });

  app.get("/runner/data-moves/:id/parts/:part", async (c) => {
    const target = await askingTarget(c.req.header("authorization"));
    const transfer = relay.find(c.req.param("id"), target, "to");
    const got = await transfer.take(partNumber(c.req.param("part")), c.req.raw.signal);
    if (!got) return c.body(null, 204);
    if ("end" in got) return c.json(got.end, 200, { "cache-control": "no-store" });
    return new Response(got.part as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": "application/octet-stream",
        "x-nearzero-part-bytes": String(got.part.length),
        "cache-control": "no-store",
      },
    });
  });

  return app;
}
