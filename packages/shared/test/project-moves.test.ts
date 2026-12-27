import { describe, expect, test } from "bun:test";
import { commandParamsSchemas, moveChoicesSchema, startMoveRequestSchema } from "../src/index.ts";

/** Moving a project (spec 55): what its requests and its runner commands take. */

const ID = "11111111-1111-4111-8111-111111111111";

describe("the requests", () => {
  test("choices have safe defaults: nothing old is deleted", () => {
    expect(moveChoicesSchema.parse({ workspaceId: ID })).toEqual({
      workspaceId: ID,
      servers: {},
      deleteOld: false,
    });
    const servers = {
      host: { way: "copy" as const, serverId: ID },
      [ID]: { way: "bring" as const },
    };
    expect(moveChoicesSchema.parse({ workspaceId: ID, servers }).servers).toEqual(servers);
  });

  test("anything else is refused", () => {
    for (const wrong of [
      {},
      { workspaceId: "studio" },
      { workspaceId: ID, servers: { [ID]: { way: "share" } } },
      { workspaceId: ID, servers: { [ID]: { way: "copy", serverId: "host" } } },
    ]) {
      expect(moveChoicesSchema.safeParse(wrong).success).toBe(false);
    }
    expect(startMoveRequestSchema.safeParse({ workspaceId: ID, confirm: "Shop" }).success).toBe(
      false,
    );
  });
});

describe("the runner's commands", () => {
  const send = commandParamsSchemas["data.send"];

  test("a place is a volume's name or a stack's own name, never a path", () => {
    const place = (value: object) => send.safeParse({ transferId: ID, place: value }).success;
    expect(place({ type: "volume", name: "web-uploads" })).toBe(true);
    expect(place({ type: "stack", project: "shop-a1b2c3" })).toBe(true);
    for (const name of ["/etc", "../x", "-v", "", "a b", "x".repeat(256)]) {
      expect(place({ type: "volume", name })).toBe(false);
    }
    for (const project of ["..", "shop/../x", "Shop", "shop-", "", "a".repeat(64)]) {
      expect(place({ type: "stack", project })).toBe(false);
    }
  });

  test("only what carries a move's id can be taken away again", () => {
    const forget = commandParamsSchemas["data.forget"];
    expect(forget.safeParse({ moveId: "" }).success).toBe(false);
    expect(forget.parse({ moveId: ID })).toEqual({ moveId: ID, stacks: [] });
  });
});
