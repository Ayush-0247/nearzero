import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { SERVER_ACCESS_TEXT } from "@nearzero/shared";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Locator, type Page } from "playwright";
import {
  addFakeServer,
  connectFakeHost,
  type FakeHost,
  type FakeServer,
  handoffFolder,
} from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * What a server lets Nearzero do, in the browser (spec 65.4): the Security tab of a server's
 * window and About Nearzero say the level the server gave, with the command that changes it there
 * one press away. The page follows the server when it changes, and security updates go on at both
 * levels. Looked at in Light, Dark and Dusk at 375 and 1440px, with nothing wider than the screen.
 *
 *   bun test e2e/server-level.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …           (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4196 and 4496 and a database named nz_sl_….
 * Screenshots go to test-artifacts/server-level/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "server-level");
const THEMES = ["light", "dark", "dusk"] as const;
const WIDTHS = [375, 1440] as const;
type Theme = (typeof THEMES)[number];
const OWNER = { email: "owner@example.com", password: "level-password-1" };
const CHECKED = [
  "::nz::family apt",
  "::nz::system Ubuntu 24.04.1 LTS",
  "::nz::automatic on",
  "::nz::managed yes",
  "::nz::security 0",
  "::nz::other 0",
  "::nz::restart no",
  "::nz::done",
  "",
].join("\n");

let stack: Stack;
let api: ApiSession;
let browser: Browser;
let workspace = "";
let server: FakeServer;
let host: FakeHost;
const problems: string[] = [];

async function newPage(
  theme: Theme,
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const base = stack.consoleUrl;
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => problems.push(`${theme} ${width}: ${error.message}`));
  return { context, page };
}

async function open(page: Page, path: string): Promise<void> {
  const response = await page.goto(`${stack.consoleUrl}/${workspace}/dashboard/${path}`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(200);
}

async function securityTab(page: Page): Promise<Locator> {
  await page.evaluate(
    (id) =>
      document.dispatchEvent(
        new CustomEvent("nz:server-details", { detail: { serverId: id }, cancelable: true }),
      ),
    server.id,
  );
  const dialog = page.locator("#nz-server-details");
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('[data-sd-tab="security"]').click();
  return dialog;
}

/** Nothing under the part is wider than the screen. */
async function sideways(part: Locator): Promise<string[]> {
  return part.evaluate((root) => {
    const wide: string[] = [];
    const page = document.documentElement;
    if (page.scrollWidth > page.clientWidth) wide.push(`page ${page.scrollWidth}`);
    for (const element of [root, ...root.querySelectorAll<HTMLElement>("*")]) {
      if (!(element instanceof HTMLElement) || element.offsetParent === null) continue;
      const box = element.getBoundingClientRect();
      if (box.width > 0 && (box.right > window.innerWidth + 0.5 || box.left < -0.5)) {
        wide.push(`${element.tagName.toLowerCase()}.${element.className} ${box.left}–${box.right}`);
      }
    }
    return wide;
  });
}

/** Opens the closed steps, copies the command, and answers both. */
async function command(page: Page, part: Locator): Promise<{ shown: string; copied: string }> {
  const steps = part.locator("[data-access-steps]");
  expect(await steps.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  await steps.locator("summary").click();
  const shown = ((await steps.locator("[data-access-command]").textContent()) ?? "").trim();
  await steps.locator("[data-access-copy]").click();
  await page.waitForTimeout(200);
  return { shown, copied: await page.evaluate(() => navigator.clipboard.readText()) };
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  const handoff = await handoffFolder("level");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "level",
    controlPort: 4196,
    consolePort: 4496,
    databasePrefix: "nz_sl",
    env: { NEARZERO_PUBLIC_IP: "203.0.113.10", NEARZERO_RUNNER_HANDOFF_DIR: handoff },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  workspace = (await api.call<{ workspace: { slug: string } }>("GET", "/workspace")).workspace.slug;
  host = await connectFakeHost(stack.controlUrl, handoff);
  server = await addFakeServer(stack.controlUrl, api, { name: "web-1" });
  for (const kind of ["task.run", "server.security-updates"]) {
    server.runner.extraHandlers.set(kind, async (_params, write) => {
      write(CHECKED);
      return { exitCode: 0, stopped: false, timedOut: false };
    });
  }
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await host?.close();
  await stack?.stop();
});

describe("what a server lets Nearzero do (spec 65.4)", () => {
  test("a runner from before there was a choice shows nothing about it", async () => {
    const { context, page } = await newPage("dark", 1440);
    try {
      await open(page, "servers");
      const dialog = await securityTab(page);
      await dialog.locator("[data-sd-updates]").waitFor();
      expect(await dialog.locator("[data-sd-access]").isVisible()).toBe(false);
      await open(page, "settings");
      expect(await page.locator("[aria-labelledby=nz-about-access]").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("the Security tab says Full access, and the command that narrows it, copied as shown", async () => {
    server.runner.access = "full";
    await server.restart(200);
    const { context, page } = await newPage("light", 1440);
    try {
      await open(page, "servers");
      const part = (await securityTab(page)).locator("[data-sd-access]");
      await part.waitFor({ state: "visible" });
      expect((await part.locator("[data-sd-access-level]").textContent())?.trim()).toBe(
        "Full access",
      );
      expect((await part.locator("summary").textContent())?.trim()).toBe("Allow apps only");
      expect(await part.locator("[data-sd-access-key]").isVisible()).toBe(false);
      expect((await part.locator("[data-infotip-bubble]").first().textContent())?.trim()).toBe(
        SERVER_ACCESS_TEXT.info,
      );
      const said = await command(page, part);
      expect(said).toEqual({
        shown: "sudo /usr/local/bin/nearzero-runner allow apps",
        copied: "sudo /usr/local/bin/nearzero-runner allow apps",
      });

      // Changed on the server: the open window follows, with the command that goes back.
      server.runner.access = "apps";
      await server.restart(200);
      await page.waitForFunction(
        () => document.querySelector("[data-sd-access-level]")?.textContent?.trim() === "Apps only",
      );
      expect((await part.locator("summary").textContent())?.trim()).toBe("Allow full access");
      expect((await part.locator("[data-sd-access-key-text]").textContent())?.trim()).toBe(
        SERVER_ACCESS_TEXT.key("root"),
      );
      expect(await command(page, part)).toEqual({
        shown: "sudo /usr/local/bin/nearzero-runner allow full",
        copied: "sudo /usr/local/bin/nearzero-runner allow full",
      });
    } finally {
      await context.close();
    }
  }, 120_000);

  test("with Apps only, security updates go on and a task on the server says how to allow it", async () => {
    // One that was going when the server went away in the last test may have left its error.
    const asked = Date.now();
    await api.call("POST", `/servers/${server.id}/security-updates/check`);
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { updates } = await api.call<{
        updates: { checking: boolean; check: { at: string } | null; checkError: unknown };
      }>("GET", `/servers/${server.id}/security-updates`);
      if (!updates.checking && updates.check && Date.parse(updates.check.at) >= asked) {
        expect(updates.checkError).toBeNull();
        break;
      }
      if (Date.now() > deadline) throw new Error(`Never checked: ${JSON.stringify(updates)}`);
      await Bun.sleep(300);
    }
    await expect(
      api.call("POST", "/tasks", {
        name: "tidy",
        place: "server",
        serverId: server.id,
        shell: "bash",
        cron: "0 0 1 1 *",
        timeZone: "UTC",
        script: "echo hi",
        enabled: false,
      }),
    ).rejects.toThrow("sudo /usr/local/bin/nearzero-runner allow full");
  }, 60_000);

  test("About Nearzero says it for Nearzero's own server, with that server's own command", async () => {
    host.runner.access = "full";
    await host.restart(200);
    const { context, page } = await newPage("dusk", 1440);
    try {
      await open(page, "settings");
      const card = page.locator("[aria-labelledby=nz-about-access]");
      await card.waitFor();
      expect(await card.textContent()).toContain("Full access");
      expect(await command(page, card)).toEqual({
        shown: "sudo nearzero allow apps",
        copied: "sudo nearzero allow apps",
      });
    } finally {
      await context.close();
    }
  }, 120_000);

  test("it fits in every theme, on a phone and a desktop", async () => {
    host.runner.access = "apps";
    await host.restart(200);
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const { context, page } = await newPage(theme, width);
        try {
          await open(page, "servers");
          const part = (await securityTab(page)).locator("[data-sd-access]");
          await part.waitFor({ state: "visible" });
          await page.waitForTimeout(300);
          await page.screenshot({ path: `${SHOTS}/tab-${theme}-${width}.png` });
          await part.locator("summary").click();
          expect(await sideways(part)).toEqual([]);
          await page.waitForTimeout(150);
          await page.screenshot({ path: `${SHOTS}/tab-open-${theme}-${width}.png` });
          await open(page, "settings");
          const card = page.locator("[aria-labelledby=nz-about-access]");
          await card.locator("summary").click();
          expect(await sideways(card)).toEqual([]);
          await card.scrollIntoViewIfNeeded();
          await page.waitForTimeout(150);
          await page.screenshot({ path: `${SHOTS}/about-${theme}-${width}.png` });
        } finally {
          await context.close();
        }
      }
    }
    expect(problems).toEqual([]);
  }, 240_000);
});
