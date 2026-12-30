import { beforeEach, describe, expect, test } from "bun:test";
import {
  deployResultTitle,
  settleDeployTitle,
  tellDeployInTitle,
  withoutDeployResult,
} from "../src/client/deploy-title.ts";

/** A deploy's result in the title of a tab in the background. */

const PLAIN = "storefront · Nearzero";
const tab = (visibilityState: DocumentVisibilityState) => ({ title: PLAIN, visibilityState });

describe("the title with a deploy's result", () => {
  test("a finished and a failed deploy each have their own mark", () => {
    expect(deployResultTitle(PLAIN, "active")).toBe("✓ Deployed · storefront · Nearzero");
    expect(deployResultTitle(PLAIN, "not_running")).toBe("✓ Deployed · storefront · Nearzero");
    expect(deployResultTitle(PLAIN, "failed")).toBe("✗ Deploy failed · storefront · Nearzero");
  });

  test("a cancelled deploy says nothing", () => {
    expect(deployResultTitle(PLAIN, "cancelled")).toBe(PLAIN);
  });

  test("a newer result takes the place of the one before", () => {
    const failed = deployResultTitle(PLAIN, "failed");
    expect(deployResultTitle(failed, "failed")).toBe(failed);
    expect(deployResultTitle(failed, "active")).toBe("✓ Deployed · storefront · Nearzero");
    expect(deployResultTitle(failed, "cancelled")).toBe(PLAIN);
  });

  test("takes only its own mark off again", () => {
    expect(withoutDeployResult(deployResultTitle(PLAIN, "active"))).toBe(PLAIN);
    expect(withoutDeployResult(deployResultTitle(PLAIN, "failed"))).toBe(PLAIN);
    expect(withoutDeployResult(PLAIN)).toBe(PLAIN);
  });
});

describe("the tab's title around a deploy", () => {
  // What one test left to tell is seen, so the next starts afresh.
  beforeEach(() => settleDeployTitle(tab("visible")));

  test("stays as it is while the tab is in front", () => {
    const page = tab("visible");
    tellDeployInTitle("active", page);
    expect(page.title).toBe(PLAIN);
    settleDeployTitle(page);
    expect(page.title).toBe(PLAIN);
  });

  test("shows the result in the background, and is back to normal once looked at", () => {
    const page = tab("hidden");
    tellDeployInTitle("failed", page);
    expect(page.title).toBe("✗ Deploy failed · storefront · Nearzero");
    page.visibilityState = "visible";
    settleDeployTitle(page);
    expect(page.title).toBe(PLAIN);
    // Told once: the tab going to the background again doesn't bring it back.
    page.visibilityState = "hidden";
    settleDeployTitle(page);
    expect(page.title).toBe(PLAIN);
  });

  test("keeps the result when the page is drawn again before anyone is back", () => {
    const page = tab("hidden");
    tellDeployInTitle("active", page);
    page.title = PLAIN;
    settleDeployTitle(page);
    expect(page.title).toBe("✓ Deployed · storefront · Nearzero");
  });
});
