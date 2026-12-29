import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FRAMEWORK_LOGOS, frameworkLogo } from "../src/lib/framework-logos.ts";

/**
 * Calm pages (spec 66.10 to 66.15): what a row can do is in its three dots, an app's framework is
 * its logo, sections and tables are cards with an edge, and what explains a page waits behind an ⓘ.
 */
const src = join(import.meta.dir, "../src");
const read = (path: string) => readFileSync(join(src, path), "utf8");
const files = (folder: string, end: string): string[] =>
  readdirSync(join(src, folder), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(end))
    .map((path) => join(folder, path));
const rule = (css: string, selector: string) => {
  const start = css.indexOf(`  ${selector} {`);
  expect(start).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("}", start));
};

describe("an app's framework (66.11)", () => {
  test("every framework and language a build can name has a logo", () => {
    const detect = readFileSync(
      join(import.meta.dir, "../../../runner/src/builds/detect.ts"),
      "utf8",
    );
    const names = [
      ...[...detect.matchAll(/^ {2}\[[^\]]*?, "([^"]+)"\],$/gm)].map((match) => match[1]),
      ...[...detect.matchAll(/\? "([A-Z][^"]+)"/g)].map((match) => match[1]),
      ...[...detect.matchAll(/language: "([^"]+)"/g)].map((match) => match[1]),
    ].filter((name): name is string => Boolean(name));
    expect(names.length).toBeGreaterThan(25);
    // A static site has no brand: its card keeps the cube.
    expect(names.filter((name) => name !== "Static" && !frameworkLogo(name))).toEqual([]);
  });

  test("the logos are drawable, and an unknown name gets none", () => {
    for (const [name, logo] of Object.entries(FRAMEWORK_LOGOS)) {
      expect({ name, ok: /^[Mm][\d\s.,a-zA-Z-]+$/.test(logo.path) }).toEqual({ name, ok: true });
      if (logo.color) expect(logo.color).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(frameworkLogo("Something else")).toBeNull();
    expect(frameworkLogo(null)).toBeNull();
    expect(frameworkLogo("constructor")).toBeNull();
  });
});

describe("a section is a card with an edge (66.14)", () => {
  const css = read("styles/components.css");

  test("sections, tables and folds have their box", () => {
    for (const box of [rule(css, ".nz-card"), rule(css, ".nz-table-wrap")]) {
      expect(box).toContain("border: 1px solid var(--nz-card-line)");
      expect(box).toContain("background: var(--nz-card)");
    }
    expect(rule(read("styles/projects.css"), ".nz-folds")).toContain("border: 1px solid");
  });

  test("nothing on Analytics or the Firewall takes a card's edge away", () => {
    for (const sheet of ["m10.css", "refresh-analytics.css", "firewall.css"]) {
      expect(read(`styles/${sheet}`)).not.toMatch(
        /\.nz-(?:an-cards|analytics-grid|fw-grid|fw-lists)[^{]*> \.nz-card[^{]*\{[^}]*border: 0/,
      );
    }
  });

  test("Deployments, Tasks and Requests fill a card, with its pages at the bottom", () => {
    for (const page of [
      "pages/[workspace]/dashboard/deployments/index.astro",
      "pages/[workspace]/dashboard/tasks/index.astro",
      "components/logs/VisitsTable.astro",
    ]) {
      expect(read(page)).toContain("nz-table-wrap--flush");
      expect(read(page)).toMatch(/class="nz-card nz-[a-z-]*card/);
    }
  });
});

describe("a row's actions (66.10)", () => {
  test("lists have no loose Edit, Delete or Remove buttons", () => {
    const loose: string[] = [];
    for (const path of [...files("components", ".astro"), ...files("pages", ".astro")]) {
      for (const cell of read(path).match(
        /<td[^>]*nz-(?:cell-actions|col-actions)[\s\S]*?<\/td>/g,
      ) ?? []) {
        if (/<Button(?![^>]*icon=)[^>]*>\s*(?:Edit|Delete|Remove|History|Test)\s*</.test(cell)) {
          loose.push(path);
        }
      }
    }
    expect(loose).toEqual([]);
  });
});

describe("what explains a page waits behind an ⓘ (66.15)", () => {
  test("a card's sentence is on its ⓘ, not under its title", () => {
    const head = read("components/ui/CardHead.astro");
    expect(head).toContain('const about = [text, info].filter(Boolean).join(" ");');
    expect(head).not.toContain("<p");
  });

  test("the steps for a sign-in provider are on the headings, one per provider and protocol", () => {
    const page = read("pages/[workspace]/dashboard/settings/security/single-sign-on.astro");
    expect(page.match(/data-sso-guide=/g)).toHaveLength(2);
    expect(page).not.toMatch(/<p\s+class="nz-sso-guide"/);
  });

  test("Analytics has one toolbar line and says its state in words only when something is wrong", () => {
    const page = read("pages/[workspace]/dashboard/analytics/index.astro");
    expect(page.match(/class="nz-view-bar/g)).toHaveLength(1);
    // No dot and no words while requests are recorded (67.4).
    expect(page).not.toContain("ANALYTICS_MESSAGES.recording");
    expect(page).toContain("{!(page.recording.enabled && page.recording.runnerOnline) && (");
  });
});
