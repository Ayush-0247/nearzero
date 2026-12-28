import { describe, expect, test } from "bun:test";
import { AGENT_POLICIES } from "@nearzero/shared/browser";
import { AGENT_GROUP_TABS, unsavedText } from "../src/lib/agent-policy-rules.ts";
import { glideSeconds } from "../src/lib/glide.ts";
import { sentenceTime } from "../src/lib/time.ts";

/** One part of a page at a time, one line per name, and dates that read in a sentence (spec 61). */

describe("Agent policies, a group at a time (spec 61.4)", () => {
  test("every group of switches has a tab", () => {
    const groups = new Set(Object.values(AGENT_POLICIES).map((policy) => policy.group));
    expect(new Set(Object.keys(AGENT_GROUP_TABS))).toEqual(groups as Set<string>);
  });

  test("the warning names each group with a change, in the order of the tabs", () => {
    const inGroup = (group: string) =>
      Object.entries(AGENT_POLICIES)
        .filter(([, policy]) => policy.group === group)
        .map(([key]) => key);
    const changed = (...groups: string[]) =>
      Object.fromEntries(groups.flatMap((group) => inGroup(group).map((key) => [key, true])));
    expect(unsavedText(changed("Projects"))).toBe("Unsaved changes in Projects.");
    expect(unsavedText(changed("Production", "Apps and services", "Projects"))).toBe(
      "Unsaved changes in Projects, Apps and Production.",
    );
  });
});

describe("a time inside a sentence (spec 61.4)", () => {
  const now = new Date("2026-12-28T16:30:00Z");
  test.each([
    ["2026-12-28T09:05:00Z", "today, 9:05 AM"],
    ["2026-12-27T20:23:00Z", "yesterday, 8:23 PM"],
    ["2026-12-24T20:23:00Z", "Dec 24, 8:23 PM"],
    ["2025-12-24T20:23:00Z", "Dec 24, 2025, 8:23 PM"],
  ])("%s", (at, text) => {
    expect(sentenceTime(new Date(at), now, "UTC").replace(/\u202f/g, " ")).toBe(text);
  });
});

describe("text that glides past (spec 61.7)", () => {
  test("longer text takes longer, and a word or two never rushes by", () => {
    expect(glideSeconds(4)).toBe(2.4);
    expect(glideSeconds(200)).toBeCloseTo(11.6);
    expect(glideSeconds(400)).toBeGreaterThan(glideSeconds(200));
  });
});
