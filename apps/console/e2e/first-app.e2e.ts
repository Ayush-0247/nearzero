import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { ONE_LINE_VALUES } from "@nearzero/shared/browser";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import {
  addFakeServer,
  connectFakeHost,
  type FakeHost,
  type FakeServer,
  handoffFolder,
} from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * A first app from its form to its address (spec 60.9 to 60.11), and where a server's Traefik
 * files and About's parts are (60.8), in the browser against a pretend server:
 * - variables reach the app whichever way they were typed: .env text left in its box, a file
 *   pasted into NAME, rows; what can't be read stays in the box, and a value without a name
 *   stops the create;
 * - while the build waits or runs the panel says which, and Copy sits in the log's own corner;
 * - an app that listens nowhere says "Not answering" on its page and its cards, with why, and
 *   goes back to Running by itself;
 * - Traefik opens from a server's menu and keeps to that server; About switches its parts;
 * - on a phone and a desktop, in every theme, nothing scrolls sideways.
 *
 *   bun test e2e/first-app.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …        (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4205 and 4505 and a database named nz_fa_….
 * Screenshots go to test-artifacts/first-app/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "first-app");
const OWNER = { email: "owner@example.com", password: "first-app-1" };
const REPOSITORY = "https://github.com/example/storefront";
const THEMES = ["light", "dark", "dusk"] as const;
const ENV = [
  "# The shop",
  "API_URL=https://api.example.com",
  'JWT_KEY = "two words" # changes every month',
  "export REGION=eu",
].join("\n");
const READ = [
  { name: "API_URL", value: "https://api.example.com" },
  { name: "JWT_KEY", value: "two words" },
  { name: "REGION", value: "eu" },
];

let stack: Stack;
let api: ApiSession;
let host: FakeHost;
let server: FakeServer;
let sql: SQL;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let base = "";
const problems: string[] = [];

async function open(target: Page, path: string): Promise<void> {
  const response = await target.goto(`${stack.consoleUrl}${path}`, { waitUntil: "load" });
  expect(response?.status()).toBe(200);
}

/** The form's Configure step for a public repository, with a name. */
async function configure(name: string, target = page): Promise<void> {
  await open(target, `${base}/new-application`);
  await target.getByLabel("Public repository URL").fill(REPOSITORY);
  await target.getByRole("button", { name: "Continue" }).click();
  await target.locator("[data-app-configure]").waitFor();
  await target.locator('[data-app-configure] input[name="name"]').fill(name);
}

const pasteBox = () => page.locator("[data-app-env-paste-text]");
const rows = () => page.locator("[data-env-row]");

/** Creates the app and reads its variables back from the API. */
async function created(): Promise<{ name: string; value: string }[]> {
  await page.getByRole("button", { name: "Create application" }).click();
  await page.waitForURL(/\/services\/[^/]+$/);
  const id = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  const { rows: saved } = await api.call<{ rows: { name: string; value: string }[] }>(
    "POST",
    `/services/${id}/variables/reveal`,
  );
  return saved.map(({ name, value }) => ({ name, value }));
}

/** The page in every theme, wide and at 390px, where nothing may scroll sideways. */
async function everywhere(path: string, name: string, ready: (target: Page) => Promise<void>) {
  await Promise.all(
    THEMES.flatMap((theme) =>
      ([1280, 390] as const).map(async (width) => {
        const own = await browser.newContext({ viewport: { width, height: 860 } });
        await own.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
          { name: "nz_theme", value: theme, url: stack.consoleUrl },
        ]);
        const target = await own.newPage();
        target.on("pageerror", (error) => problems.push(`${name}: ${error.message}`));
        await open(target, path);
        await ready(target);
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
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  const folder = await handoffFolder("first-app");
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "first-app",
    controlPort: Number(process.env.NEARZERO_TEST_CONTROL_PORT ?? 4205),
    consolePort: Number(process.env.NEARZERO_TEST_CONSOLE_PORT ?? 4505),
    databasePrefix: "nz_fa",
    env: { NEARZERO_RUNNER_HANDOFF_DIR: folder, NEARZERO_PLATFORM_DOMAIN: "apps.example.test" },
  });
  sql = new SQL(stack.env.DATABASE_URL as string);
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  host = await connectFakeHost(stack.controlUrl, folder);
  server = await addFakeServer(stack.controlUrl, api, { name: "Norwood" });
  const files = (text: string) => async () => ({
    files: [{ name: "compress.yml", contents: `# ${text}\nhttp: {}\n` }],
  });
  server.runner.extraHandlers.set("router.files", files("Norwood"));
  host.runner.extraHandlers.set("router.files", files("the host"));
  const made = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "storefront" },
  );
  base = `/acme/dashboard/projects/${made.project.id}/${made.environmentId}`;
  browser = await chromium.launch();
  context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
  ]);
  await context.route("**/git/default-branch", (route) =>
    route.fulfill({ json: { branch: "main", lookedUp: true } }),
  );
  page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => problems.push(error.message));
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await sql?.close();
  await server?.close();
  await host?.close();
  await stack?.stop();
});

describe("variables typed on the New application page all reach the app (spec 60.9)", () => {
  test(".env text left in its box", async () => {
    await configure("left-in-box");
    await page.getByRole("button", { name: "Paste .env format" }).click();
    await pasteBox().fill(ENV);
    expect(await created()).toEqual(READ);
  }, 60_000);

  test("a whole file pasted into a name, and a row typed by hand", async () => {
    await configure("into-a-name");
    await page.getByRole("button", { name: "Add variable" }).click();
    await page.evaluate((text) => {
      const input = document.querySelector<HTMLInputElement>("[data-env-name]");
      const data = new DataTransfer();
      data.setData("text/plain", text);
      input?.focus();
      input?.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, ENV);
    await page.locator("text=Added 3 variables from the paste.").waitFor();
    expect(await rows().count()).toBe(3);
    await page.getByRole("button", { name: "Add variable" }).click();
    await rows().last().locator("[data-env-name]").fill("RETRIES");
    await rows().last().locator("[data-env-value]").fill("3");
    expect(await created()).toEqual([...READ, { name: "RETRIES", value: "3" }]);
  }, 60_000);

  test("a line that can't be read stays, and nothing is created until it's settled", async () => {
    await configure("one-bad-line");
    await page.getByRole("button", { name: "Paste .env format" }).click();
    await pasteBox().fill(`${ENV}\nnot a variable\n`);
    await page.getByRole("button", { name: "Create application" }).click();
    await page
      .locator("text=Some lines of the .env text can't be read. Correct or remove them")
      .waitFor();
    expect(page.url()).toContain("/new-application");
    expect(await pasteBox().inputValue()).toBe("not a variable");
    expect(await rows().count()).toBe(3);
    // A value whose name was forgotten is asked about, too.
    await pasteBox().fill("");
    await page.getByRole("button", { name: "Add variable" }).click();
    await rows().last().locator("[data-env-value]").fill("forgotten");
    await page.getByRole("button", { name: "Create application" }).click();
    await page.locator("text=Row 4 has a value but no name. Give it a name.").waitFor();
    await rows().last().locator("[data-env-name]").fill("SAID");
    expect(await created()).toEqual([...READ, { name: "SAID", value: "forgotten" }]);
  }, 60_000);

  test("a value over several lines is refused, not joined into one", async () => {
    await configure("several-lines");
    await page.getByRole("button", { name: "Add variable" }).click();
    const key = ["-----BEGIN KEY-----", "MIIEvQ", "-----END KEY-----"].join("\n");
    const value = rows().last().locator("[data-env-value]");
    const paste = async (text: string) => {
      await page.evaluate((copied) => navigator.clipboard.writeText(copied), text);
      await value.focus();
      await page.keyboard.press("ControlOrMeta+v");
    };
    await paste(key);
    await page.locator("[data-app-env-notes]").getByText(ONE_LINE_VALUES).waitFor();
    expect(await value.inputValue()).toBe("");
    await paste("one line\n");
    expect(await value.inputValue()).toBe("one line");
    // A whole file pasted over it: the keyboard goes on in the rows it filled.
    await paste(ENV);
    await page.locator("text=Added 3 variables from the paste.").waitFor();
    expect(
      await rows()
        .last()
        .locator("[data-env-value]")
        .evaluate((field) => field === document.activeElement),
    ).toBe(true);
  }, 60_000);

  test("the rows fit a phone: the value is as wide as its name", async () => {
    const phone = await context.newPage();
    await phone.setViewportSize({ width: 390, height: 860 });
    await configure("on-a-phone", phone);
    await phone.getByRole("button", { name: "Add variable" }).click();
    const name = await phone.locator("[data-env-row] [data-env-name]").boundingBox();
    const value = await phone.locator("[data-env-row] [data-env-value]").boundingBox();
    expect(value?.width).toBe(name?.width);
    expect(value?.width).toBeGreaterThan(200);
    await phone.close();
  }, 60_000);
});

describe("an app that isn't answering says so (spec 60.10, 60.11)", () => {
  let service = "";

  test("the panel tells waiting from building, with Copy in the log's corner", async () => {
    server.runner.holdBuilds();
    await configure("shop");
    await page.getByRole("button", { name: "Create & deploy" }).click();
    const panel = page.locator("[data-build-panel]");
    await panel.locator("[data-log-state]", { hasText: "Building" }).waitFor();
    await panel.locator("text=Building and starting the new container.").waitFor();
    const copy = await panel.locator(".nz-log-corner").boundingBox();
    const log = await panel.locator(".nz-log-box").boundingBox();
    if (!copy || !log) throw new Error("The log or its Copy button isn't on the page");
    expect(Math.round(log.x + log.width - copy.x - copy.width)).toBe(6);
    expect(Math.round(copy.y - log.y)).toBe(6);
    await panel.getByRole("button", { name: "Copy the log" }).click();
    await page.locator(".nz-toast", { hasText: "Logs copied" }).waitFor();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      "Deploying shop (Application)",
    );
    const href = (await panel.locator("[data-build-open]").getAttribute("href")) ?? "";
    service = href.split("/").at(-1) ?? "";

    // A second build waits for the first: its panel says so.
    const second = await context.newPage();
    await configure("waits", second);
    await second.getByRole("button", { name: "Create & deploy" }).click();
    const waiting = second.locator("[data-build-panel]");
    await waiting.locator("[data-log-state]", { hasText: "Queued" }).waitFor();
    await waiting.locator("text=Waiting for the build to start.").waitFor();
    await second.close();

    server.runner.releaseBuilds();
    await panel
      .locator("[data-build-message]", { hasText: "Deployment complete. It's live at:" })
      .waitFor({ timeout: 40_000 });
  }, 120_000);

  test("Not answering, with why, on its page and its cards; Running again by itself", async () => {
    await page.goto(`${stack.consoleUrl}${base}/overview`, { waitUntil: "load" });
    const cards = await context.newPage();
    await open(cards, `${base}/overview`);
    await open(page, `${base}/services/${service}`);
    const shown = (target: Page) => target.locator(`[data-service-status="${service}"]:visible`);
    await shown(page).first().getByText("Running").waitFor();
    expect(await page.locator("[data-not-answering]").isVisible()).toBe(false);

    // What the watch on the server finds (apps/control/test/answers.test.ts), minutes sooner.
    server.runner.listeningAnswer = () => ({ readable: true, via: "namespace", sockets: [] });
    const gap = { ports: [3000], listening: [], inside: [], fromDeploy: false };
    const since = new Date(Date.now() - 5 * 60_000).toISOString();
    const silence = () => sql`update deployment set finished_at = ${since},
      unanswered = ${JSON.stringify({ ...gap, since })}::text::jsonb
      where service_id = ${service} and status = 'active'`;
    await silence();
    await server.runner.sendState();
    const notice = page.locator("[data-not-answering]");
    await notice.waitFor({ state: "visible" });
    expect(await notice.textContent()).toContain(
      "nothing in it accepts connections on port 3000, so visitors get Bad Gateway",
    );
    expect(await notice.getByRole("link", { name: "Logs" }).getAttribute("href")).toEndWith(
      `/services/${service}/logs`,
    );
    await shown(page).first().getByText("Not answering").waitFor();
    await cards.locator(".nz-canvas").getByText("Not answering").first().waitFor();
    await everywhere(`${base}/services/${service}`, "not-answering", (target) =>
      target.locator("[data-not-answering]").waitFor({ state: "visible" }),
    );

    server.runner.listeningAnswer = null;
    await sql`update deployment set unanswered = null where service_id = ${service}`;
    await notice.waitFor({ state: "hidden" });
    await shown(page).first().getByText("Running").waitFor();
    await cards.locator(".nz-canvas").getByText("Not answering").first().waitFor({
      state: "hidden",
    });
    await cards.close();

    // The page, drawn again meanwhile, says why the second time too.
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.href = location.pathname;
      document.body.append(link);
      link.click();
    });
    await page.locator('[data-answers-was="true"]').waitFor({ state: "attached" });
    await silence();
    await notice.waitFor({ state: "visible", timeout: 40_000 });
    await sql`update deployment set unanswered = null where service_id = ${service}`;
    await notice.waitFor({ state: "hidden", timeout: 40_000 });
  }, 180_000);
});

describe("Traefik per server, and About in parts (spec 60.8)", () => {
  test("a server's menu opens its own Traefik files", async () => {
    await open(page, "/acme/dashboard/servers");
    await page.getByRole("button", { name: "Actions for Norwood" }).click();
    await page.getByRole("menuitem", { name: "Traefik", exact: true }).click();
    await page.waitForURL(/\/servers\/traefik\?server=/);
    await page.getByRole("heading", { name: "Traefik on Norwood" }).waitFor();
    await page.getByText("compress.yml").first().click();
    await page.locator("text=# Norwood").first().waitFor();
  }, 60_000);

  test("changes to a file that aren't saved are asked about before another one opens", async () => {
    const other = await addFakeServer(stack.controlUrl, api, { name: "Summerfield" });
    try {
      other.runner.extraHandlers.set("router.files", async () => ({
        files: [{ name: "compress.yml", contents: "# Summerfield\nhttp: {}\n" }],
      }));
      server.runner.extraHandlers.set("router.files", async () => ({
        files: ["compress.yml", "headers.yml"].map((name) => ({
          name,
          contents: `# Norwood ${name}\nhttp: {}\n`,
        })),
      }));
      await open(page, "/acme/dashboard/servers");
      await page.getByRole("button", { name: "Actions for Norwood" }).click();
      await page.getByRole("menuitem", { name: "Traefik", exact: true }).click();
      await page.getByRole("link", { name: "compress.yml" }).click();
      const text = page.locator("[data-router-file-text]");
      await page.locator("text=# Norwood compress.yml").waitFor();
      const ask = page.locator("#nz-leave-unsaved");
      const mine = "# mine\nhttp: {}\n";
      await page.getByRole("switch", { name: "Edit" }).click();
      await text.fill(mine);
      await page.getByRole("link", { name: "headers.yml" }).click();
      await ask.waitFor({ state: "visible" });
      expect(await ask.textContent()).toContain("Your changes to compress.yml aren't saved.");
      await ask.getByRole("button", { name: "Stay" }).click();
      expect(await text.inputValue()).toBe(mine);
      // The picker goes back to the server whose file this still is.
      const picker = page.getByRole("combobox", { name: "Server" });
      await picker.selectOption({ label: "Summerfield" });
      await ask.waitFor({ state: "visible" });
      await ask.getByRole("button", { name: "Stay" }).click();
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLSelectElement>('select[name="server"]')?.selectedOptions[0]
            ?.textContent === "Norwood",
      );
      expect(await text.inputValue()).toBe(mine);
      // Written back as it was, there is nothing to lose.
      await text.fill("# Norwood compress.yml\nhttp: {}\n");
      await page.getByRole("link", { name: "headers.yml" }).click();
      await page.locator("text=# Norwood headers.yml").waitFor();
      await page.getByRole("switch", { name: "Edit" }).click();
      await text.fill(mine);
      await picker.selectOption({ label: "Summerfield" });
      await ask.getByRole("button", { name: "Leave without saving" }).click();
      await page.getByRole("heading", { name: "Traefik on Summerfield" }).waitFor();
    } finally {
      await other.close();
    }
  }, 90_000);

  test("About Nearzero shows one part at a time, the host's Traefik among them", async () => {
    await open(page, "/acme/dashboard/settings");
    const views = page.locator(".nz-about-views");
    for (const part of ["Monitoring", "Cleanup", "Traefik", "Overview"]) {
      await views.getByRole("link", { name: part, exact: true }).click();
      await views.locator('[aria-current="page"]', { hasText: part }).waitFor();
    }
    await everywhere("/acme/dashboard/settings?view=traefik", "about-traefik", (target) =>
      target.getByText("compress.yml").first().waitFor(),
    );
  }, 90_000);

  test("every page starts the same way: heading, one line, tabs, then what narrows it (67)", async () => {
    /** Pages with parts, pages with a toolbar only, and pages opened from another one. */
    await open(page, `${base}/services`);
    const service = await page
      .locator('main a[href*="/services/"]')
      .evaluateAll((links) =>
        links
          .map((link) => link.getAttribute("href") ?? "")
          .find((href) => /\/services\/[0-9a-f-]{36}$/.test(href)),
      );
    if (!service) throw new Error("no service to open");
    const pages: Record<string, { path: string; tabs?: true; bar?: true; back?: true }> = {
      Analytics: { path: "/acme/dashboard/analytics", tabs: true, bar: true },
      "Analytics, Requests": {
        path: "/acme/dashboard/analytics?view=requests",
        tabs: true,
        bar: true,
      },
      Logs: { path: `${base}/logs`, tabs: true, bar: true },
      "App output": { path: `${base}/logs?view=output`, tabs: true, bar: true },
      Members: { path: "/acme/dashboard/settings/members", tabs: true },
      "Roles and access": { path: "/acme/dashboard/settings/members?tab=access", tabs: true },
      Servers: { path: "/acme/dashboard/servers", tabs: true, bar: true },
      "SSH keys": { path: "/acme/dashboard/servers?tab=ssh-keys", tabs: true },
      Firewall: { path: "/acme/dashboard/firewall", tabs: true },
      About: { path: "/acme/dashboard/settings", tabs: true },
      "Agent policies": { path: "/acme/dashboard/settings/agent-policies" },
      Projects: { path: "/acme/dashboard/projects", bar: true },
      Deployments: { path: "/acme/dashboard/deployments", bar: true },
      "Audit log": { path: "/acme/dashboard/settings/audit-log", bar: true },
      Domains: { path: "/acme/dashboard/domains", tabs: true },
      Services: { path: `${base}/services` },
      Notifications: { path: "/acme/dashboard/settings/notifications" },
      "A service": { path: service, tabs: true, back: true },
      "A service's settings": { path: `${service}/settings`, tabs: true, back: true },
      "New application": { path: `${base}/new-application`, back: true },
    };
    await Promise.all(
      [1440, 1024, 390].map(async (width) => {
        const own = await browser.newContext({ viewport: { width, height: 860 } });
        await own.addCookies([
          { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
        ]);
        const target = await own.newPage();
        for (const [name, wants] of Object.entries(pages)) {
          await open(target, wants.path);
          const seen = await target.evaluate(() => {
            const main = document.querySelector("main") ?? document.body;
            const box = (element: Element) => {
              const { left, right, top, bottom, width } = element.getBoundingClientRect();
              return { left, right, top, bottom, width, middle: (top + bottom) / 2 };
            };
            const first = (selector: string) => {
              const found = [...main.querySelectorAll<HTMLElement>(selector)].find(
                (element) => element.checkVisibility() && !element.closest("dialog, [popover]"),
              );
              return found ? box(found) : null;
            };
            const bar = [
              ...main.querySelectorAll<HTMLElement>(
                ".nz-view-bar, .nz-servers-filter, .nz-projects-toolbar, .nz-deploys-filters",
              ),
            ].find((element) => element.checkVisibility());
            const controls = [
              ...(bar?.querySelectorAll<HTMLElement>("input, select, button, a") ?? []),
            ]
              .filter(
                (element) =>
                  element.checkVisibility() &&
                  !element.closest("[popover]") &&
                  element.getBoundingClientRect().width > 1,
              )
              .map(box);
            const chosen = main.querySelector(
              '.nz-tabline .nz-tab:is([aria-selected="true"], [aria-current="page"])',
            );
            return {
              headings: main.querySelectorAll("h1").length,
              heading: first(".nz-pagehead h1"),
              back: first(".nz-pagehead .nz-back"),
              text: first(".nz-pagehead-text"),
              tabs: first(".nz-tabline"),
              underline: chosen ? getComputedStyle(chosen, "::after").height : null,
              search: first('input[type="search"]'),
              controls,
              dot: main.querySelector(".nz-analytics-state") !== null,
              wide: document.documentElement.scrollWidth - window.innerWidth,
            };
          });
          const where = `${name} at ${width}`;
          expect(seen.wide, where).toBeLessThanOrEqual(0);
          expect(seen.headings, where).toBe(1);
          const { heading, text, back, tabs, search, controls } = seen;
          if (!heading || !text) throw new Error(`${where}: no heading, or nothing under it`);
          // The line on what the page is for, right under its title and level with its start.
          expect(text.top - heading.bottom, where).toBeGreaterThanOrEqual(0);
          expect(text.top - heading.bottom, where).toBeLessThanOrEqual(8);
          const edge = text.left;
          if (wants.back) {
            if (!back) throw new Error(`${where}: no way back`);
            expect(Math.abs(back.middle - heading.middle), where).toBeLessThanOrEqual(1);
            expect(back.right, where).toBeLessThanOrEqual(heading.left);
          } else {
            expect(back, where).toBeNull();
            expect(Math.abs(heading.left - edge), where).toBeLessThanOrEqual(1);
          }
          if (wants.tabs) {
            if (!tabs) throw new Error(`${where}: no tabs`);
            expect(tabs.top, where).toBeGreaterThanOrEqual(text.bottom);
            expect(Math.abs(tabs.left - edge), where).toBeLessThanOrEqual(1);
            expect(seen.underline, where).toBe("2px");
          } else expect(tabs, where).toBeNull();
          if (wants.bar) {
            const [start] = controls;
            const end = controls.at(-1);
            if (!start || !end) throw new Error(`${where}: an empty toolbar`);
            expect(start.top, where).toBeGreaterThanOrEqual((tabs ?? text).bottom + 12);
            // App output's picker has its label before it.
            if (name !== "App output")
              expect(Math.abs(start.left - edge), where).toBeLessThanOrEqual(1);
            if (width > 640) {
              for (const control of controls) {
                expect(Math.abs(control.middle - start.middle), where).toBeLessThanOrEqual(1);
              }
            }
          }
          if (search && width > 640) expect(search.width, where).toBeLessThanOrEqual(241);
          // Nothing beside Analytics' title while requests are recorded (67.4).
          if (name.startsWith("Analytics")) expect(seen.dot, where).toBe(false);
        }
        await own.close();
      }),
    );
  }, 120_000);

  test("a member sees About without its parts, and no line where they would be", async () => {
    const email = "sam@example.com";
    await api.call("POST", "/workspace/members", {
      email,
      name: "Sam Rivera",
      password: OWNER.password,
      role: "member",
    });
    const member = await ApiSession.signIn(stack.consoleUrl, email, OWNER.password);
    const own = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await own.addCookies([
      { name: "nz_session", value: member.sessionToken(), url: stack.consoleUrl },
    ]);
    const target = await own.newPage();
    await open(target, "/acme/dashboard/settings");
    expect(await target.locator(".nz-about-views").count()).toBe(0);
    const line = target.locator(".nz-settings-views");
    for (const one of await line.all()) expect(await one.isVisible()).toBe(false);
    await own.close();
  }, 60_000);

  test("no page threw an error", () => {
    expect(problems).toEqual([]);
  });
});
