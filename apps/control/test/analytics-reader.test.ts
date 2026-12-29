import { describe, expect, test } from "bun:test";
import type { AccessLogPiece } from "@nearzero/shared";
import { AccessLogReader } from "../src/analytics/reader.ts";
import type { RunnerHub } from "../src/runners/hub.ts";

/** A router's request log in memory, read as the runner reads the file (spec 13.1). */
class LogFile {
  text = "";
  /** Called once with the next piece already read, before it is handed over. */
  beforeAnswer: (() => void) | null = null;

  add(path: string): void {
    this.text += `${JSON.stringify({
      ClientHost: "203.0.113.9",
      DownstreamStatus: 200,
      Duration: 1_000_000,
      RequestHost: "shop.example.com",
      RequestMethod: "GET",
      RequestPath: path,
      StartUTC: "2026-12-29T07:00:00Z",
      time: "2026-12-29T07:00:00Z",
    })}\n`;
  }

  hub(): Pick<RunnerHub, "command"> {
    const command = async (_target: string, _kind: string, params: unknown) => {
      const { fromOffset } = params as { fromOffset: number | null };
      const size = this.text.length;
      const start = fromOffset === null || fromOffset > size ? 0 : fromOffset;
      const piece: AccessLogPiece = {
        exists: true,
        size,
        fileId: "1:1",
        start,
        end: size,
        data: Buffer.from(this.text.slice(start)).toString("base64"),
      };
      const then = this.beforeAnswer;
      this.beforeAnswer = null;
      then?.();
      return piece;
    };
    return { command } as unknown as Pick<RunnerHub, "command">;
  }
}

const paths = (reader: AccessLogReader) => reader.entries().map((entry) => entry.path);

describe("a request log that is emptied while it is being read", () => {
  test("deleted requests don't come back, and none of the new ones is missed", async () => {
    const file = new LogFile();
    const reader = new AccessLogReader("host");
    file.add("/old-1");
    file.add("/old-2");
    file.beforeAnswer = () => {
      // "Delete all" is pressed while this answer is on its way.
      file.text = "";
      reader.reset();
      for (const name of ["a", "b", "c", "d", "e"]) file.add(`/new-${name}`);
    };
    await reader.sync(file.hub());
    expect(paths(reader)).toEqual([]);
    await reader.sync(file.hub());
    expect(paths(reader)).toEqual(["/new-a", "/new-b", "/new-c", "/new-d", "/new-e"]);
  });

  test("a second page that asks meanwhile gets the new requests", async () => {
    const file = new LogFile();
    const reader = new AccessLogReader("host");
    file.add("/old");
    let second: Promise<void> | null = null;
    file.beforeAnswer = () => {
      file.text = "";
      reader.reset();
      file.add("/new");
      second = reader.sync(file.hub());
    };
    await reader.sync(file.hub());
    await second;
    expect(paths(reader)).toEqual(["/new"]);
  });
});
