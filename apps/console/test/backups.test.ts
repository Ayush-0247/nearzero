import { describe, expect, test } from "bun:test";
import { dueText, testLine } from "../src/lib/backups.ts";

/** What a backup schedule's row says about a late run and its restore test (spec 53). */

describe("when a late backup was due (spec 53.1)", () => {
  const now = new Date("2026-12-27T09:30:00Z");

  test("the day in words when it is near, and always the clock time", () => {
    expect(dueText(new Date("2026-12-27T03:00:00Z"), now, "UTC")).toBe("Due today at 03:00");
    expect(dueText(new Date("2026-12-26T03:05:00Z"), now, "UTC")).toBe("Due yesterday at 03:05");
    expect(dueText(new Date("2026-12-20T03:00:00Z"), now, "UTC")).toMatch(/^Due .*20.* at 03:00$/);
  });

  test("in the server's time zone, whatever the browser's is", () => {
    // 20:00 UTC on the 26th is already the 27th in Kolkata.
    expect(dueText(new Date("2026-12-26T20:00:00Z"), now, "Asia/Kolkata")).toBe(
      "Due today at 01:30",
    );
  });
});

describe("a restore test in one line (spec 53.2)", () => {
  const run = { note: null, error: null };

  test("what was found and why it wasn't tested wait behind the line", () => {
    expect(
      testLine({ ...run, status: "succeeded", note: "12 tables, 48.0 MB" }, "2 days ago"),
    ).toEqual({ text: "Restore tested 2 days ago", detail: "12 tables, 48.0 MB" });
    expect(testLine({ ...run, status: "cancelled", error: "No room." }, "today")).toEqual({
      text: "Restore test skipped today",
      detail: "No room.",
    });
  });

  test("a failure's reason is shown on the row itself, so it isn't repeated here", () => {
    expect(testLine({ ...run, status: "failed", error: "Damaged." }, "today")).toEqual({
      text: "Restore test failed today",
      detail: "",
    });
    for (const status of ["queued", "running"] as const) {
      expect(testLine({ ...run, status }, "")).toEqual({ text: "Testing a restore", detail: "" });
    }
  });
});
