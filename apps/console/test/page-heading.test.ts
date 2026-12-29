import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  COMPOSE_TEXT,
  environmentTexts,
  PAGE_TEXTS,
  serviceText,
  settingsText,
} from "../src/lib/page-texts.ts";
import type { ServiceTab } from "../src/lib/routes.ts";
import { SERVICE_TAB_LABELS, SETTINGS_ENTRIES } from "../src/lib/routes.ts";

/** Spec 67: every page starts the same way. */
const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(join(SRC, path), "utf8");
const astro = (dir: string) =>
  (readdirSync(join(SRC, dir), { recursive: true }) as string[])
    .filter((name) => name.endsWith(".astro"))
    .map((name) => join(dir, name));

describe("a page's heading (spec 67.1)", () => {
  test("every page in the console says what it is for under its title", () => {
    const silent: string[] = [];
    for (const path of [
      ...astro("pages/[workspace]"),
      ...astro("components"),
      ...astro("layouts"),
    ]) {
      for (const [head] of read(path).matchAll(/<PageHead\b[\s\S]*?>(?=\s|$)/g)) {
        // "Page not found" says it all in the page itself.
        if (!/\stext=|title="Page not found"/.test(head))
          silent.push(`${path}: ${head.split("\n")[0]}`);
      }
    }
    expect(silent).toEqual([]);
  });

  test("the title, the line and the back arrow come from one place", () => {
    const own = [...astro("pages/[workspace]"), ...astro("components"), ...astro("layouts")]
      .filter((path) => !path.endsWith("ui/PageHead.astro"))
      .filter((path) => /<h1\b[^>]*class="nz-title/.test(read(path)));
    expect(own).toEqual([]);
    const head = read("components/ui/PageHead.astro");
    // The back arrow is on the title's own line.
    const line = head.slice(head.indexOf('class="nz-pagehead-line"'));
    expect(line.indexOf("nz-back")).toBeGreaterThan(0);
    expect(line.indexOf("nz-back")).toBeLessThan(line.indexOf("<h1"));
    expect(line.indexOf("nz-pagehead-text")).toBeGreaterThan(line.indexOf("<h1"));
  });

  test("each line is one short sentence", () => {
    const tabs = Object.keys(SERVICE_TAB_LABELS) as ServiceTab[];
    const lines = [
      ...Object.values(PAGE_TEXTS),
      ...Object.values(environmentTexts("production")),
      ...tabs.flatMap((tab) => [serviceText(tab, false), serviceText(tab, true)]),
      ...SETTINGS_ENTRIES.map((entry) => settingsText(entry.key, "Acme")),
      COMPOSE_TEXT,
    ];
    for (const line of lines) {
      expect(line).toMatch(/^[A-Z].*\.$/);
      expect([line, line.length <= 90]).toEqual([line, true]);
      expect(line.slice(0, -1)).not.toContain(". ");
    }
  });
});

describe("what a line promises is on the page", () => {
  test("a project's Logs speak of requests only to those who see them", () => {
    const { logs, output } = environmentTexts("production");
    expect(logs).toContain("Requests");
    expect(output).not.toMatch(/request/i);
    expect(read("components/logs/ProjectLogs.astro")).toContain(
      'environmentTexts(environment.name)[can.requests ? "logs" : "output"]',
    );
  });

  test("an app's Settings don't send anyone there for what is on its Overview", () => {
    // Source and Build are on Overview (AppOverview.astro); Settings has the deploys and domains.
    expect(serviceText("overview", false)).toMatch(/code or image/);
    expect(serviceText("settings", false)).not.toMatch(/code|built|image/);
    expect(serviceText("settings", false)).toMatch(/domains/);
  });

  test("Deployments doesn't say it lists all of them, since a member may see some", () => {
    expect(PAGE_TEXTS.deployments).not.toMatch(/every|all/i);
  });
});

describe("the browser's code and the pages agree", () => {
  test("every class it looks up is written by a page or by the code itself", () => {
    const sources = (readdirSync(SRC, { recursive: true }) as string[]).filter((name) =>
      /\.(astro|tsx?)$/.test(name),
    );
    const selector = /(?<![\w-])\.(nz-[a-z0-9-]+)/g;
    const written = new Set<string>();
    for (const name of sources)
      for (const [word] of read(name)
        .replace(selector, " ")
        .matchAll(/nz-[a-z0-9-]+/g))
        written.add(word);
    const missing: string[] = [];
    for (const name of sources.filter((path) => path.startsWith("client/")))
      for (const [, looked = ""] of read(name).matchAll(selector))
        if (!written.has(looked)) missing.push(`${name}: .${looked}`);
    expect([...new Set(missing)]).toEqual([]);
  });
});

describe("a page's parts (spec 67.2)", () => {
  test("are underlined tabs on the line under the heading, not a boxed switch", () => {
    for (const path of [
      "pages/[workspace]/dashboard/analytics/index.astro",
      "pages/[workspace]/dashboard/servers/index.astro",
      "pages/[workspace]/dashboard/domains/index.astro",
      "components/logs/ProjectLogs.astro",
      "components/firewall/FirewallFrame.astro",
      "components/services/ServiceHeader.astro",
      "layouts/SettingsLayout.astro",
    ]) {
      expect([path, read(path).includes('<div class="nz-tabline')]).toEqual([path, true]);
      expect([path, read(path).includes("nz-segmented")]).toEqual([path, false]);
    }
  });

  test("a tab's count is a word of its own to a screen reader", () => {
    for (const tabs of ["PartTabs", "LinkTabs"]) {
      expect(read(`components/ui/${tabs}.astro`)).toMatch(/\{" "\}\s*<span class="nz-count">/);
    }
  });
});
