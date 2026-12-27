import { describe, expect, test } from "bun:test";
import type { MovePlan, MovePlanItem, ProjectMoveView } from "@nearzero/shared";
import {
  choiceOf,
  moveDetail,
  moveEnded,
  moveItemDetail,
  moveItemLook,
  moveSummary,
  moveTitle,
  planItemDetail,
  serverOptions,
} from "../src/lib/project-moves.ts";

/** The words of Move to another workspace (spec 55.6). */

const MB = 1024 * 1024;
const SERVER = "11111111-1111-4111-8111-111111111111";
const TARGET = "22222222-2222-4222-8222-222222222222";

function item(over: Partial<MovePlanItem> = {}): MovePlanItem {
  return {
    serviceId: "s",
    name: "web",
    kind: "application",
    environmentName: "production",
    way: "copy",
    bytes: 10 * MB,
    down: true,
    ...over,
  };
}

function plan(items: MovePlanItem[], over: Partial<MovePlan> = {}): MovePlan {
  return {
    project: { id: "p", name: "Shop" },
    to: { id: "w", name: "Studio", slug: "studio", refusal: null },
    servers: [
      {
        id: SERVER,
        name: "old-1",
        isHost: false,
        services: items.length,
        way: "bring",
        bringRefusal: null,
        to: null,
      },
    ],
    targets: [{ id: TARGET, name: "new-1" }],
    destinations: [],
    destinationId: null,
    schedules: 0,
    items,
    copyBytes: 20 * MB,
    downtime: items.some((one) => one.down),
    dns: [],
    changes: [],
    notCopied: [],
    blockers: [],
    canMove: true,
    fingerprint: "fingerprint",
    ...over,
  };
}

function move(over: Partial<ProjectMoveView> = {}): ProjectMoveView {
  return {
    id: "m",
    state: "running",
    phase: "copying",
    project: { id: "p", name: "Shop" },
    from: { name: "Acme", slug: "acme" },
    to: { name: "Studio", slug: null },
    waitingFor: null,
    switched: false,
    canCancel: true,
    cancelling: false,
    items: [],
    message: "Copying the data.",
    error: null,
    notes: [],
    createdAt: "2026-12-27T10:00:00.000Z",
    finishedAt: null,
    ...over,
  };
}

const runItem = (over: Partial<ProjectMoveView["items"][number]>) => ({
  serviceId: "s",
  name: "web",
  kind: "application" as const,
  environmentName: "production",
  copies: true,
  state: "copying" as const,
  totalBytes: null,
  copiedBytes: 0,
  error: null,
  ...over,
});

describe("what a move does, in one sentence", () => {
  test("nothing to move, or servers that come along", () => {
    expect(moveSummary(plan([]))).toBe("Shop has no services, so it moves at once.");
    const brought = item({ way: "bring", bytes: null, down: false });
    expect(moveSummary(plan([brought]))).toBe(
      "Its service moves with its server and keeps running.",
    );
    expect(moveSummary(plan([brought, brought]))).toBe(
      "Its 2 services move with their servers and keep running.",
    );
  });

  test("a copy says how much, and what is down for it", () => {
    expect(moveSummary(plan([item(), item()]))).toBe(
      "Everything stops while its data is copied (20.0 MB), then starts in Studio.",
    );
    const brought = item({ way: "bring", bytes: null, down: false });
    expect(moveSummary(plan([item(), brought]))).toBe(
      "1 service of 2 stops while the data is copied (20.0 MB), then starts in Studio.",
    );
    expect(moveSummary(plan([item(), item(), brought]))).toBe(
      "2 services of 3 stop while the data is copied (20.0 MB), then start in Studio.",
    );
    expect(moveSummary(plan([item({ down: false })], { copyBytes: null }))).toBe(
      "Nothing is running, so nothing stops while the data is copied.",
    );
  });
});

describe("a server's choices", () => {
  test("it comes along only when it can", () => {
    expect(serverOptions(plan([item()]), SERVER)).toEqual([
      { value: "bring", label: "The server moves too", selected: true },
      { value: `copy:${TARGET}`, label: "Copy to new-1", selected: false },
    ]);
    const stays = plan([item()]);
    Object.assign(stays.servers[0] as object, {
      way: "copy",
      bringRefusal: "It also runs other projects.",
      to: { id: TARGET, name: "new-1" },
    });
    expect(serverOptions(stays, SERVER)).toEqual([
      { value: `copy:${TARGET}`, label: "Copy to new-1", selected: true },
    ]);
    expect(serverOptions(stays, "another")).toEqual([]);
  });

  test("where it can't come along, the server to copy to is asked for, never assumed", () => {
    const open = plan([item()], {
      targets: [
        { id: TARGET, name: "new-1" },
        { id: SERVER, name: "new-2" },
      ],
    });
    Object.assign(open.servers[0] as object, {
      way: null,
      bringRefusal: "It also runs other projects.",
      to: null,
    });
    expect(serverOptions(open, SERVER)).toEqual([
      { value: "", label: "Choose a server", selected: true },
      { value: `copy:${TARGET}`, label: "Copy to new-1", selected: false },
      { value: `copy:${SERVER}`, label: "Copy to new-2", selected: false },
    ]);
    // With nowhere to copy to, there is nothing to choose.
    expect(serverOptions({ ...open, targets: [] }, SERVER)).toEqual([]);
  });

  test("what a choice means in the request", () => {
    expect(choiceOf("bring")).toEqual({ way: "bring", serverId: null });
    expect(choiceOf(`copy:${TARGET}`)).toEqual({ way: "copy", serverId: TARGET });
    expect(choiceOf("")).toBeNull();
  });
});

describe("a service's row", () => {
  test("in the plan: where it is and how much is copied", () => {
    expect(planItemDetail(item())).toBe("production · 10.0 MB");
    expect(planItemDetail(item({ bytes: null }))).toBe("production");
    expect(planItemDetail(item({ way: "bring", bytes: 5 }))).toBe("production");
  });

  test("on its way: how far, or what went wrong", () => {
    expect(moveItemDetail(runItem({}))).toBe("production");
    expect(moveItemDetail(runItem({ copiedBytes: 3 * MB }))).toBe("production · 3.0 MB");
    expect(moveItemDetail(runItem({ copiedBytes: 3 * MB, totalBytes: 10 * MB }))).toBe(
      "production · 3.0 MB of 10.0 MB",
    );
    // A tar archive is a little more than the files in it.
    expect(moveItemDetail(runItem({ copiedBytes: 11 * MB, totalBytes: 10 * MB }))).toBe(
      "production · 11.0 MB",
    );
    expect(moveItemDetail(runItem({ state: "failed", error: "The build failed." }))).toBe(
      "production: The build failed.",
    );
  });

  test("one that has stopped says so while it waits for its turn", () => {
    expect(moveItemLook({ phase: "stopping" }, { state: "stopping" }).label).toBe("Stopping…");
    expect(moveItemLook({ phase: "copying" }, { state: "stopping" })).toEqual({
      label: "Stopped",
      pill: "idle",
    });
    expect(moveItemLook({ phase: "finished" }, { state: "done" }).label).toBe("Moved");
  });
});

test("the dialog's title and the line under the message", () => {
  expect(moveTitle(move())).toBe("Moving Shop to Studio");
  expect(moveTitle(move({ state: "done" }))).toBe("Shop moved");
  expect(moveTitle(move({ state: "cancelled" }))).toBe("Shop wasn't moved");
  expect(moveDetail(move())).toBe("You can close this. It keeps going.");
  expect(moveDetail(move({ waitingFor: "new-1 isn't connected." }))).toBe(
    "Waiting: new-1 isn't connected.",
  );
  expect(moveDetail(move({ state: "failed", error: "The disk is full." }))).toBe(
    "The disk is full.",
  );
  expect(moveDetail(move({ state: "done" }))).toBeNull();
});

describe("a move that ended while its dialog was closed", () => {
  test("says how it went, with what is left to know", () => {
    expect(
      moveEnded(
        move({
          state: "done",
          switched: true,
          message: "Shop is in Studio now.",
          notes: ["Point shop.example.com at 203.0.113.9."],
        }),
      ),
    ).toEqual({
      text: "Shop is in Studio now. Point shop.example.com at 203.0.113.9.",
      tone: "success",
    });
    expect(
      moveEnded(
        move({
          state: "failed",
          message: "Nothing was moved.",
          error: "This server's disk is full.",
        }),
      ),
    ).toEqual({ text: "Shop: Nothing was moved. This server's disk is full.", tone: "error" });
  });

  test("a service that didn't start there is not a success", () => {
    const items = [runItem({ state: "done" }), runItem({ state: "failed", error: "It crashed." })];
    expect(moveEnded(move({ state: "done", message: "Shop is in Studio now.", items })).tone).toBe(
      "error",
    );
  });
});
