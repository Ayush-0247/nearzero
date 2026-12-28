import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { HOST_DEPLOYS_WARNING } from "@nearzero/shared";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { connectFakeHost, type FakeHost, handoffFolder } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * One server for everything in the console (spec 58), against a running control plane whose own
 * server has a pretend runner:
 * - with no server, the Servers page, the way to a first deployment and every create form offer
 *   "Use this server", which asks once and then puts the picker in place with everything typed
 *   still there;
 * - an app made that way deploys on that server, which gets a card on the Servers page;
 * - the switch under Settings, About Nearzero turns it off again and back on;
 * - at 375px in every theme nothing scrolls sideways.
 *
 *   bun test e2e/one-server.e2e.ts --timeout=900000  (builds the console first)
 *   E2E_SKIP_BUILD=1 bun test …                      (runs the build already made)
 *
 * Needs the development PostgreSQL; uses ports 4288 and 4588 (or NEARZERO_TEST_CONTROL_PORT and
 * NEARZERO_TEST_CONSOLE_PORT) and a database nz_one_…. Screenshots go to
 * test-artifacts/one-server/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const BUILD = "test-artifacts/one-server-build";
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "one-server");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const THEMES = ["light", "dark", "dusk"] as const;

let stack: Stack;
let api: ApiSession;
let host: FakeHost;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let base = "";
let environmentId = "";
const problems: string[] = [];

const turn = (on: boolean) => api.call("PUT", "/host/deploys", { on });
const ask = () => page.locator("#nz-host-deploys");

async function open(target: Page, path: string): Promise<void> {
  const response = await target.goto(`${stack.consoleUrl}${path}`, { waitUntil: "load" });
  expect(response?.status()).toBe(200);
}

async function toast(text: string): Promise<void> {
  await page.locator(".nz-toast", { hasText: text }).first().waitFor();
}

/** "Use this server" in `scope`, and yes to its one question. */
async function useThisServer(scope = page.locator("main")): Promise<void> {
  await scope.getByRole("button", { name: "Use this server" }).click();
  await ask().waitFor({ state: "visible" });
  expect(await ask().textContent()).toContain(HOST_DEPLOYS_WARNING);
  await ask().getByRole("button", { name: "Use this server" }).click();
  await ask().waitFor({ state: "hidden" });
}

async function openDatabase(): Promise<ReturnType<Page["locator"]>> {
  await open(page, `${base}/overview`);
  await page.getByRole("button", { name: "Add new" }).first().click();
  await page.getByRole("menuitem", { name: "Database", exact: true }).click();
  const dialog = page.locator("#nz-database-create");
  await dialog.waitFor({ state: "visible" });
  return dialog;
}

/** The page in every theme, wide and at 375px, where nothing may scroll sideways. */
async function everywhere(
  path: string,
  name: string,
  before: (target: Page) => Promise<void> = async () => {},
): Promise<void> {
  await Promise.all(
    THEMES.flatMap((theme) =>
      ([1280, 375] as const).map(async (width) => {
        const own = await browser.newContext({ viewport: { width, height: 820 } });
        await own.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const target = await own.newPage();
        target.on("pageerror", (error) => problems.push(`${name}: ${error.message}`));
        await open(target, path);
        await before(target);
        await target.evaluate(async () => {
          const ending = document
            .getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
          await Promise.all(ending.map((animation) => animation.finished.catch(() => undefined)));
        });
        const wide = await target.evaluate(() => document.documentElement.scrollWidth);
        expect([name, theme, width, wide <= width]).toEqual([name, theme, width, true]);
        await target.screenshot({ path: resolve(SHOTS, `${name}-${theme}-${width}.png`) });
        await own.close();
      }),
    ),
  );
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  const ownBuild = process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1";
  if (ownBuild) await $`bunx astro build --outDir ${BUILD}`.cwd(CONSOLE_ROOT).quiet();
  const folder = await handoffFolder("one-server");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "one-server",
    controlPort: 4288,
    consolePort: 4588,
    databasePrefix: "nz_one",
    ...(ownBuild ? { consoleEntry: `./${BUILD}/server/entry.mjs` } : {}),
    env: { NEARZERO_RUNNER_HANDOFF_DIR: folder },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  host = await connectFakeHost(stack.controlUrl, folder);
  const made = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "storefront" },
  );
  environmentId = made.environmentId;
  base = `/acme/dashboard/projects/${made.project.id}/${environmentId}`;
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  page.on("pageerror", (error) => problems.push(error.message));
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await host?.close();
  await stack?.stop();
});

describe("one server for everything (spec 58)", () => {
  test("with no server, the Servers page and the create forms offer Nearzero's own", async () => {
    await everywhere("/acme/dashboard/servers", "servers-empty", async (target) => {
      await target.getByRole("button", { name: "Use this server" }).waitFor();
    });
    await everywhere("/acme/dashboard/servers", "ask", async (target) => {
      await target.getByRole("button", { name: "Use this server" }).click();
      await target.locator("#nz-host-deploys").waitFor({ state: "visible" });
    });
    await everywhere(`${base}/overview`, "database", async (target) => {
      await target.getByRole("button", { name: "Add new" }).first().click();
      await target.getByRole("menuitem", { name: "Database", exact: true }).click();
      const dialog = target.locator("#nz-database-create");
      await dialog.getByRole("button", { name: "Use this server" }).waitFor();
      expect(await dialog.getByRole("button", { name: "Create database" }).isDisabled()).toBe(true);
    });
  }, 90_000);

  test("cancelling the question changes nothing", async () => {
    await open(page, "/acme/dashboard/servers");
    await page.getByRole("button", { name: "Use this server" }).click();
    await ask().getByRole("button", { name: "Cancel" }).click();
    await ask().waitFor({ state: "hidden" });
    const { targets } = await api.call<{ targets: unknown[] }>("GET", "/servers/targets");
    expect(targets).toMatchObject([{ id: "host", takesServices: false }]);
  }, 30_000);

  test("the way to a first deployment offers it too, and has its tick at once", async () => {
    await everywhere("/acme/dashboard/projects", "guide", async (target) => {
      await target.locator(".nz-guide").getByRole("button", { name: "Use this server" }).waitFor();
    });
    await open(page, "/acme/dashboard/projects");
    const step = page.locator(".nz-guide li").first();
    expect(await step.getAttribute("data-stage")).toBe("next");
    await useThisServer(page.locator(".nz-guide"));
    await page.locator('.nz-guide li[data-stage="done"]').waitFor();
    expect(await page.getByRole("button", { name: "Use this server" }).count()).toBe(0);
    await page.locator(".nz-guide").getByRole("link", { name: "Template" }).waitFor();
    await turn(false);
  }, 60_000);

  test("a template's form gets the picker without losing the template", async () => {
    await open(page, `${base}/overview?add=template`);
    await page.locator('[data-template="uptime-kuma"]').click();
    const dialog = page.locator("#nz-template-create");
    await dialog.waitFor({ state: "visible" });
    await useThisServer(dialog);
    expect(await dialog.locator('select[name="serverId"]').inputValue()).toBe("host");
    expect(await dialog.getByLabel("Name", { exact: true }).inputValue()).toBe("Uptime Kuma");
    expect(await dialog.getByRole("button", { name: "Deploy" }).isDisabled()).toBe(false);
    await turn(false);
  }, 45_000);

  test("in the new application form the picker appears with what was typed, and the app deploys there", async () => {
    await open(page, `${base}/new-application`);
    await page.locator("[data-app-mode]").click();
    const form = page.locator("[data-app-image]");
    await form.getByLabel("Name", { exact: true }).fill("web");
    await form.getByLabel("Container image", { exact: true }).fill("nginx:alpine");
    const create = form.getByRole("button", { name: "Create & deploy" });
    expect(await create.isDisabled()).toBe(true);
    await useThisServer(form);
    await toast("Apps can run on this server now");
    const picker = form.locator('select[name="serverId"]');
    expect(await picker.inputValue()).toBe("host");
    expect(await picker.locator("option").allTextContents()).toEqual(["Nearzero host"]);
    expect(await form.getByLabel("Name", { exact: true }).inputValue()).toBe("web");
    expect(await form.getByLabel("Container image", { exact: true }).inputValue()).toBe(
      "nginx:alpine",
    );
    // The Git form on the same page has it too.
    expect(await page.locator('[data-app-configure] select[name="serverId"]').count()).toBe(1);
    await create.click();
    const deadline = Date.now() + 45_000;
    for (;;) {
      const { services } = await api.call<{
        services: { name: string; serverId: string; status: string }[];
      }>("GET", `/environments/${environmentId}/services`);
      if (services[0]?.status === "running") {
        expect(services).toMatchObject([{ name: "web", serverId: "host" }]);
        break;
      }
      if (Date.now() > deadline) throw new Error(JSON.stringify(services));
      await Bun.sleep(300);
    }
  }, 90_000);

  test("the server has a card, with its settings one click away", async () => {
    await everywhere("/acme/dashboard/servers", "servers-on");
    await open(page, "/acme/dashboard/servers");
    const card = page.locator("[data-host-card]");
    expect(await card.textContent()).toContain("Ready");
    expect(await page.getByRole("button", { name: "Use this server" }).count()).toBe(0);
    await card.getByRole("link", { name: "Settings" }).click();
    await page.locator("[data-host-deploys]").waitFor();
  }, 60_000);

  test("the choice under Settings turns it off and on, and the forms follow", async () => {
    await everywhere("/acme/dashboard/settings", "about", async (target) => {
      await target.locator("#nz-about-host").scrollIntoViewIfNeeded();
    });
    await open(page, "/acme/dashboard/settings");
    const choice = page.getByRole("combobox", { name: "Apps on this server" });
    const chosen = () => choice.locator("option:checked").textContent();
    expect((await chosen())?.trim()).toBe("Apps can run here");
    // One workspace: nothing to choose between.
    expect(await page.locator("[data-host-allow]").count()).toBe(0);
    await choice.selectOption({ label: "Only Nearzero runs here" });
    await toast("New apps no longer go on this server");
    await page.reload();
    expect((await chosen())?.trim()).toBe("Only Nearzero runs here");
    // Turned on from a workspace, that workspace may use the server: its own switch follows.
    const { workspace } = await api.call<{ workspace: { id: string } }>("POST", "/workspaces", {
      name: "Studio",
    });
    const { workspaces } = await api.call<{ workspaces: { id: string; slug: string }[] }>(
      "GET",
      "/workspaces",
    );
    const acme = workspaces.find((item) => item.slug === "acme")?.id;
    await api.call("POST", `/workspaces/${workspace.id}/switch`);
    await open(page, "/studio/dashboard/settings");
    const allowed = page.locator(`#nz-host-allow-${workspace.id}`);
    expect(await allowed.count()).toBe(0);
    await choice.selectOption({ label: "Apps can run here" });
    await toast("Apps can run on this server now");
    expect(await allowed.isChecked()).toBe(true);
    await choice.selectOption({ label: "Only Nearzero runs here" });
    await toast("New apps no longer go on this server");
    await allowed.waitFor({ state: "detached" });
    await api.call("POST", `/workspaces/${acme}/switch`);
    const dialog = await openDatabase();
    await dialog.getByLabel("Name", { exact: true }).fill("cache");
    await useThisServer(dialog);
    // The form stays open over the page, with the name still in it.
    expect(await dialog.getByLabel("Name", { exact: true }).inputValue()).toBe("cache");
    expect(await dialog.locator('select[name="serverId"]').inputValue()).toBe("host");
    await dialog.getByRole("button", { name: "Create database" }).click();
    await page.waitForURL(/\/services\/[0-9a-f-]{36}/);
  }, 60_000);

  test("a Compose file from a repository still waits for an account", async () => {
    await turn(false);
    await open(page, `${base}/overview`);
    await page.getByRole("button", { name: "Add new" }).first().click();
    await page.getByRole("menuitem", { name: "Compose", exact: true }).click();
    const dialog = page.locator("#nz-compose-create");
    await dialog.getByText("From a repository").click();
    await useThisServer(dialog);
    const create = dialog.getByRole("button", { name: "Create Compose service" });
    expect(await create.isDisabled()).toBe(true);
    await dialog.getByText("Paste YAML").click();
    expect(await create.isDisabled()).toBe(false);
  }, 45_000);

  test("no page had a script error", () => {
    expect(problems).toEqual([]);
  });
});
