import { describe, expect, test } from "bun:test";
import { exactly, matching } from "../src/client/combo.ts";
import { windowHref } from "../src/lib/agent/connect-window.ts";

describe("spec 62.8: a field's own dropdown", () => {
  const branches = ["main", "release/main", "develop", "domain-fix"];

  test("everything shows until something is typed", () => {
    expect(matching(branches, "")).toEqual(branches);
    expect(matching(branches, "  ")).toEqual(branches);
  });

  test("typing narrows it, what starts with it first, in any case", () => {
    expect(matching(branches, "MAIN")).toEqual(["main", "release/main", "domain-fix"]);
    expect(matching(branches, "dev")).toEqual(["develop"]);
    expect(matching(branches, "nothing-like-it")).toEqual([]);
  });

  test("Enter keeps what was typed unless it is one of the choices, in full (spec 63.7)", () => {
    const domains = ["app.example.com", "Example.com"];
    const shown = matching(domains, "example.com");
    expect(shown).toEqual(["Example.com", "app.example.com"]);
    expect(exactly(shown, "example.com")).toBe(0);
    expect(exactly(matching(branches, "dev"), "dev")).toBe(-1);
    // An emptied field picks nothing.
    expect(exactly(matching(branches, ""), "")).toBe(-1);
  });

  test("a very long list is drawn in part: typing finds the rest", () => {
    const many = Array.from({ length: 500 }, (_, at) => `branch-${at}`);
    expect(matching(many, "")).toHaveLength(100);
    expect(matching(many, "branch-499")).toEqual(["branch-499"]);
  });
});

describe("spec 62.2: connecting a Git account in a window of its own", () => {
  test("it comes back to the page that closes the window, whatever the link said", () => {
    const origin = "https://console.example.com";
    expect(windowHref("/acme/dashboard/settings/git-providers?connect=github", origin)).toBe(
      "/acme/dashboard/settings/git-providers?connect=github&return=%2Facme%2Fdashboard%2Fconnected",
    );
    expect(windowHref("/acme/dashboard/settings/git-providers?return=%2Felsewhere", origin)).toBe(
      "/acme/dashboard/settings/git-providers?return=%2Facme%2Fdashboard%2Fconnected",
    );
  });
});
