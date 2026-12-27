import { type BackupRunStatus, formatBytes } from "@nearzero/shared/browser";
import { calendarTime } from "./time.ts";

/**
 * Small display rules for backups (spec 08 8.3, 17), shared by the server-rendered panel and
 * the browser code that updates its rows live.
 */

export type RunPill = "ok" | "run" | "warn" | "fail" | "idle";

export function pillOfRun(run: { status: BackupRunStatus } | null | undefined): RunPill {
  if (!run) return "idle";
  if (run.status === "succeeded") return "ok";
  if (run.status === "failed") return "fail";
  if (run.status === "running") return "run";
  return "idle";
}

/** When a late backup was due, beside "Late": "Due yesterday at 03:00" (spec 53.1). */
export function dueText(due: Date, now: Date, timeZone: string): string {
  const day = calendarTime(due, now, timeZone).replace(/, [^,]*$/, "");
  const clock = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(due);
  return `Due ${day === "Today" || day === "Yesterday" ? day.toLowerCase() : day} at ${clock}`;
}

export interface TestLine {
  text: string;
  /** Behind the line: what was found, or why it wasn't tested. A failure's reason is shown. */
  detail: string;
}

/** The restore test's line on a schedule's row (spec 53.2). */
export function testLine(
  test: { status: BackupRunStatus; note: string | null; error: string | null },
  when: string,
): TestLine {
  if (test.status === "succeeded") {
    return { text: `Restore tested ${when}`, detail: test.note ?? "" };
  }
  if (test.status === "failed") return { text: `Restore test failed ${when}`, detail: "" };
  if (test.status === "cancelled") {
    return { text: `Restore not tested ${when}`, detail: test.error ?? "" };
  }
  return { text: "Testing a restore", detail: "" };
}

export function sizeText(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "";
  return formatBytes(bytes);
}
