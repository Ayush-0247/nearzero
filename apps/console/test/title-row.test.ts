import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Buttons in the title row, one row of tabs, white switchers (spec 21.15). */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");
const header = read("components/services/ServiceHeader.astro");
const deployment = read("pages/[workspace]/dashboard/deployments/[id].astro");
const preview = read(
  "pages/[workspace]/dashboard/projects/[project]/[environment]/services/[service]/previews/[number].astro",
);
const layout = read("layouts/ProjectLayout.astro");
const tokens = read("styles/tokens.css");
const components = read("styles/components.css");
const motion = read("styles/motion.css");
const projects = read("styles/projects.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** The markup from `start` to the first `end` after it. */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from === -1) throw new Error(`No ${start}`);
  return text.slice(from, text.indexOf(end, from));
}

describe("a service page's title row (spec 21.15)", () => {
  const title = between(header, "<PageHead\n", "{\n  tabs.length > 1");
  const tabs = between(header, "tabs.length > 1 && (", "<PendingChanges");

  test("the actions sit on the title's line and the tabs' line holds only the tabs", () => {
    expect(title).toContain('actionsClass="nz-service-actions"');
    for (const action of [
      "actions.primary",
      "actions.redeploy",
      "actions.runtime",
      "cancel",
      "visit",
      "createUrl",
    ]) {
      expect(title).toContain(action);
    }
    expect(tabs).toContain("<LinkTabs");
    expect(tabs).not.toContain("<Button");
  });

  test("Visit or Create URL beside ⋯, which holds every other action with its icon (spec 42.1)", () => {
    const menu = between(title, "<Menu id={moreId}", "</Menu>");
    const outside = title.replace(menu, "");
    for (const attribute of [
      "data-service-action={actions.primary}",
      'data-service-action="redeploy"',
      "data-service-action={action}",
      'data-service-action="cancel"',
      "data-terminal-open={service.id}",
    ]) {
      expect(menu).toContain(attribute);
    }
    for (const icon of [
      'icon="deployments"',
      'icon="refresh"',
      "icon={runtimeIcons[action]}",
      'icon="terminal"',
      'icon="close"',
    ]) {
      expect(menu).toContain(icon);
    }
    // Stop and Cancel ask in red.
    expect(menu).toContain('data-confirm-danger={action === "stop" ? "true" : undefined}');
    expect(menu).toContain('data-confirm-label="Cancel deployment"');
    // Only Visit and Create URL are buttons of their own.
    expect(outside).not.toContain("data-service-action");
    expect(outside).toContain("href={visit}");
    expect(outside).toContain("data-create-url={service.id}");
  });

  test("⋯ is the same on every width, with a dot while changes wait", () => {
    expect(header).not.toContain("nz-head-extra");
    expect(header).not.toContain("nz-head-more");
    expect(header).toContain('{waiting && <span class="nz-head-menu-dot" aria-hidden="true" />}');
    expect(header).toContain(
      'aria-label={waiting ? (database ? "Deploy (changes waiting)" : PENDING_REDEPLOY_LABEL) : undefined}',
    );
    expect(projects).not.toContain("nz-head-more");
    expect(projects).not.toContain("nz-head-extra");
    expect(projects).toMatch(/\.nz-head-menu-dot \{[^}]*background: var\(--nz-accent\);/);
  });

  test("the deployment and preview pages keep one button and put the rest under ⋯", () => {
    const deploymentMenu = between(deployment, '<Menu id="nz-deployment-more"', "</Menu>");
    for (const action of ["cancel", "redeploy-deployment", "rollback"]) {
      expect(deploymentMenu).toContain(`data-service-action="${action}"`);
    }
    expect(deployment.replace(deploymentMenu, "")).not.toContain("data-service-action");
    expect(deployment).toContain('deployment?.preview ? "Open preview" : "Open service"');
    const previewMenu = between(preview, '<Menu id="nz-preview-more"', "</Menu>");
    expect(previewMenu).toContain('data-dialog-open="nz-preview-phone"');
    expect(previewMenu).toContain('data-dialog-open="nz-preview-remove"');
    expect(previewMenu).toContain('form="nz-preview-redeploy"');
    expect(previewMenu).toContain("View pull request");
    for (const page of [deployment, preview]) {
      expect(page).not.toContain("nz-head-extra");
      expect(page).not.toContain("nz-head-more");
    }
  });
});

describe("one row of tabs (spec 21.15)", () => {
  test("a service's pages leave out the project's row of tabs", () => {
    expect(layout).toContain('menu && section !== "service" && (\n      <div slot="subnav"');
  });
});

describe("white switchers (spec 21.15)", () => {
  test("Dark and Dusk choose white with black text; Light keeps its tint", () => {
    const dark = between(tokens, ':root[data-tone="dark"] {', "}");
    expect(dark).toContain("--nz-switch-fill: #fafafa;");
    expect(dark).toContain("--nz-switch-text: #000000;");
    const dusk = between(tokens, ':root[data-theme="dusk"] {', "}");
    expect(dusk).not.toContain("--nz-switch-");
    const light = between(tokens, ":root {", "}");
    expect(light).toContain("--nz-switch-fill: var(--nz-accent-tint);");
  });

  test("a small switch uses the switch colors; a page's tabs are words with a line under the open one (67.2)", () => {
    const chosen = between(
      components,
      '.nz-segmented > :is(.nz-segment[aria-selected="true"], .nz-tab[aria-selected="true"]) {',
      "}",
    );
    expect(chosen).toContain("background: var(--nz-switch-fill);");
    expect(chosen).toContain("color: var(--nz-switch-text);");
    const tab = between(components, '\n  .nz-tab[aria-selected="true"],', "}");
    expect(tab).toContain("color: var(--nz-text);");
    expect(tab).not.toContain("background");
    expect(between(components, ".nz-tabs:not(.nz-segmented) > .nz-tab:is(", "\n  }")).toContain(
      "background: var(--nz-tab-line);",
    );
    expect(tokens).toMatch(
      /--nz-tab-line: linear-gradient\([^;]*transparent,[^;]*var\(--nz-accent\)/,
    );
  });

  test("a chosen part's count reads on the white fill, links included", () => {
    // Analytics' views are links (aria-current), not buttons (aria-selected).
    const segmented = between(
      components,
      '.nz-segmented > .nz-tab:is([aria-selected="true"], [aria-current="page"]) .nz-count {',
      "}",
    );
    expect(segmented).toContain("background: var(--nz-switch-count-fill);");
    expect(segmented).toContain("color: var(--nz-switch-count-text);");
    expect(components).not.toMatch(
      /\n {2}\.nz-tab:is\(\[aria-selected="true"\], \[aria-current="page"\]\) \.nz-count/,
    );
  });

  test("while a switch's white highlight slides, its labels stay readable; a page's tabs slide their line", () => {
    const gliding = between(
      motion,
      ':root[data-tone="dark"] .nz-segmented[data-gliding] > .nz-tab {',
      "}",
    );
    expect(gliding).toContain("mix-blend-mode: difference;");
    expect(gliding).toContain("transition: none;");
    expect(between(motion, "\n  .nz-tab-glider {", "}")).toContain("var(--nz-tab-line) bottom");
    expect(between(motion, ".nz-segmented > .nz-tab-glider {", "}")).toContain(
      "background: var(--nz-switch-fill);",
    );
  });
});

describe("unfinished pages and the Firewall's Server dropdown (spec 21.15, 37)", () => {
  test("only a development server shows the unfinished pages, whatever NODE_ENV a build ran under", () => {
    const unfinished = read("lib/unfinished.ts");
    expect(unfinished).toContain(
      'export const SHOW_UNFINISHED: boolean = import.meta.env.MODE === "development";',
    );
    expect(unfinished).not.toContain("import.meta.env.DEV");
  });

  test("Server is a labelled dropdown in the title row, however many servers there are", () => {
    const frame = read("components/firewall/FirewallFrame.astro");
    const title = between(frame, '<PageHead title="Firewall"', "</PageHead>");
    expect(title).toContain('<label class="nz-fw-server-label" for="nz-fw-server">Server</label>');
    expect(title).toContain('id="nz-fw-server"');
    expect(title).toContain("Strict mode");
    expect(between(frame, '<div class="nz-tabline nz-fw-head">', "</div>")).not.toContain(
      "<select",
    );
    expect(frame).not.toContain("nz-fw-servers");
    expect(frame).not.toContain("data-few");
  });

  test("a range group's links centre their label", () => {
    const m10 = read("styles/m10.css");
    expect(between(m10, ".nz-range-group .nz-segment {", "}")).toContain("display: inline-flex;");
  });
});
