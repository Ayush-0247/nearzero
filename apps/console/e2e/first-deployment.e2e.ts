import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Specs 56.5 and 57 in the browser: a new workspace's way to its first running app.
 * - The guide on Projects: a server to add; once one is ready its step has the tick and the
 *   three choices show; "Template" makes "My first project" and opens the picker once.
 * - The picker: search and categories together, by keyboard, Back keeps what was typed; the
 *   form asks for a domain on a server without automatic hostnames, says what is wrong on the
 *   field it is about, and leaves nothing behind.
 * - What it creates is an ordinary Compose service, with the first visit behind its ⓘ and its
 *   passwords under Variables; the guide then leads to it.
 * - The thank you: only for the person who deployed first, following it opens the public
 *   repository and ends it.
 * - At 390px and in every theme nothing scrolls sideways.
 *
 *   bun test e2e/first-deployment.e2e.ts        (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …                 (runs the build already in dist/)
 *
 * Needs the development PostgreSQL. Nothing is asked of GitHub: its page is answered here.
 * Screenshots go to test-artifacts/first-deployment/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "first-deployment");
const ADMIN_URL =
  process.env.NEARZERO_TEST_DATABASE_URL ??
  "postgres://nearzero:nearzero-dev@127.0.0.1:55440/nearzero";
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const REPOSITORY = "https://github.com/nearzerohq/nearzero";

let stack: Stack;
let api: ApiSession;
let sql: SQL;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let server: FakeServer | undefined;
let overview = "";
const problems: string[] = [];

const projectsPage = () => `${stack.consoleUrl}/acme/dashboard/projects`;
const shown = () =>
  page.locator("[data-template-item]:visible .nz-template-name").allTextContents();
const guide = () => page.locator(".nz-guide");

async function openContext(theme: string, width: number, height: number): Promise<BrowserContext> {
  const made = await browser.newContext({ viewport: { width, height } });
  await made.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: theme, url: stack.consoleUrl },
  ]);
  await made.route(/^https:\/\/github\.com\//, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<title>Nearzero</title>" }),
  );
  return made;
}

/** Every theme on a desktop and a phone: a picture of each, and nothing wider than the screen. */
async function fits(name: string, path: string, act: (at: Page) => Promise<void>): Promise<void> {
  for (const theme of ["dusk", "light", "dark"]) {
    for (const [width, height] of [
      [1280, 860],
      [390, 844],
    ] as const) {
      const made = await openContext(theme, width, height);
      const at = await made.newPage();
      await at.goto(path);
      await act(at);
      const wide = await at.evaluate(() => {
        const root = document.querySelector("dialog[open]") ?? document.body;
        const over = [...root.querySelectorAll<HTMLElement>("*")].filter(
          (item) =>
            item.getClientRects().length > 0 && item.getBoundingClientRect().right > innerWidth + 1,
        );
        return document.documentElement.scrollWidth > innerWidth || over.length > 0;
      });
      expect(`${name} ${theme} ${width}: ${wide ? "too wide" : "fits"}`).toBe(
        `${name} ${theme} ${width}: fits`,
      );
      await at.screenshot({ path: resolve(SHOTS, `${name}-${theme}-${width}.png`) });
      await made.close();
    }
  }
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (!process.env.E2E_SKIP_BUILD) await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "first-deployment",
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  const url = new URL(ADMIN_URL);
  url.pathname = `/${stack.databaseName}`;
  sql = new SQL(url.href, { max: 1 });
  browser = await chromium.launch();
  context = await openContext("dusk", 1280, 860);
  page = await context.newPage();
  page.on("pageerror", (error) => problems.push(error.message));
}, 300_000);

afterAll(async () => {
  await browser?.close();
  await sql?.close();
  await server?.close();
  await stack?.stop();
});

describe("the way to a first deployment", () => {
  test("starts with a server, and ticks it once one is ready", async () => {
    await page.goto(projectsPage());
    await guide().getByRole("link", { name: "Add server" }).waitFor();
    expect(await page.locator("text=No projects found").count()).toBe(0);
    expect(await guide().getByRole("button", { name: "Template" }).count()).toBe(0);
    await fits("1-server", projectsPage(), (at) => at.locator(".nz-guide").waitFor());

    server = await addFakeServer(stack.controlUrl, api);
    await page.reload();
    expect(await guide().locator("li").first().getAttribute("data-stage")).toBe("done");
    expect(await guide().getByRole("link", { name: "Add server" }).count()).toBe(0);
    await fits("2-choose", projectsPage(), (at) => at.locator(".nz-guide").waitFor());
  }, 120_000);

  test("Template makes the project it needs and opens the picker once", async () => {
    await guide().getByRole("button", { name: "Template" }).click();
    await page.locator("#nz-templates[open]").waitFor();
    overview = `${stack.consoleUrl}${new URL(page.url()).pathname}`;
    expect(overview).toEndWith("/overview");
    const { projects } = await api.call<{ projects: { name: string }[] }>("GET", "/projects");
    expect(projects.map((project) => project.name)).toEqual(["My first project"]);
    expect(await shown()).toHaveLength(20);
    await page.reload();
    expect(await page.locator("dialog[open]").count()).toBe(0);
    await fits("3-picker", `${overview}?add=template`, (at) =>
      at.locator("#nz-templates[open]").waitFor(),
    );
  }, 120_000);

  test("the picker finds by word and category, by keyboard, and Back returns to it", async () => {
    await page.locator("main").getByRole("button", { name: "Choose a template" }).click();
    await page.locator("[data-template-category]").selectOption("developer");
    expect(await shown()).toEqual(["Gitea", "NocoDB", "Adminer", "Meilisearch"]);
    await page.locator("[data-template-search]").fill("sql");
    expect(await shown()).toEqual(["Adminer"]);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const form = page.locator("#nz-template-create[open]");
    await form.waitFor();
    expect(await form.locator(".nz-dialog-title").textContent()).toBe("Adminer");
    expect(await page.locator("#nz-template-name").inputValue()).toBe("Adminer");
    await form.getByRole("button", { name: "Back", exact: true }).click();
    await page.locator("#nz-templates[open]").waitFor();
    expect(await page.locator("[data-template-search]").inputValue()).toBe("sql");
    await page.locator("[data-template-search]").fill("nothing like this");
    await page.locator("text=No templates found").waitFor();
    await page.reload();
  }, 60_000);

  test("a refusal says what is wrong on its field and leaves no service behind", async () => {
    await page.locator("main").getByRole("button", { name: "Choose a template" }).click();
    await page.locator('[data-template="ghost"]').click();
    // The pretend server has no automatic hostname, and Ghost can't start without an address.
    await page.locator("#nz-template-hostname").waitFor();
    const form = page.locator("#nz-template-create");
    const errors = form.locator("[data-field-error]:visible");
    await form.getByRole("button", { name: "Deploy" }).click();
    await errors.first().waitFor();
    expect((await errors.first().textContent()) ?? "").toContain("no automatic hostname");
    await page.locator("#nz-template-hostname").fill("nonsense");
    await form.getByRole("button", { name: "Deploy" }).click();
    await form.locator("[data-field-error]:visible", { hasText: "Use a full hostname" }).waitFor();
    const environmentId = overview.split("/").at(-2);
    const { services } = await api.call<{ services: unknown[] }>(
      "GET",
      `/environments/${environmentId}/services`,
    );
    expect(services).toEqual([]);
    await fits("4-form", overview, async (at) => {
      await at.locator("main").getByRole("button", { name: "Choose a template" }).click();
      await at.locator('[data-template="ghost"]').click();
      await at.locator("#nz-template-hostname").waitFor();
      await at.locator("#nz-template-create").getByRole("button", { name: "Deploy" }).click();
      await at.locator("#nz-template-create [data-field-error]:visible").first().waitFor();
    });
  }, 120_000);

  test("a template becomes a Compose service, and the guide leads to it", async () => {
    await page.reload();
    await page.locator("main").getByRole("button", { name: "Choose a template" }).click();
    await page.locator('[data-template="grafana"]').click();
    await page.locator("#nz-template-hostname").waitFor();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    // Uptime Kuma starts without knowing its address, so the domain may stay empty.
    await page.locator('[data-template="uptime-kuma"]').click();
    await page.locator("#nz-template-hostname").waitFor();
    await page.locator("#nz-template-name").fill("Monitor");
    await page.locator("#nz-template-create").getByRole("button", { name: "Deploy" }).click();
    await page.locator("[data-compose-page]").waitFor({ timeout: 30_000 });
    expect(await page.locator(".nz-service-head h1").textContent()).toBe("Monitor");
    await page.getByRole("button", { name: "About Monitor" }).click();
    await page
      .locator("[data-infotip-bubble]", { hasText: "administrator account" })
      .first()
      .waitFor();

    await page.goto(projectsPage());
    const last = guide().locator("li").last();
    expect(await last.textContent()).toContain("Monitor");
    expect(await last.locator("a").getAttribute("href")).toContain("/services/");
    expect(await guide().locator("li").nth(1).getAttribute("data-stage")).toBe("done");
  }, 90_000);
});

describe("the thank you after it", () => {
  test("shows to the person who deployed first, and following it ends it", async () => {
    await page.goto(overview);
    expect(await page.locator("[data-star-note]").count()).toBe(0);
    await sql`update workspace set first_deployed_at = now(),
      first_deployed_by = (select id from person where lower(email) = ${OWNER.email})`;
    await fits("5-thanks", overview, (at) => at.locator("[data-star-note]").waitFor());
    await page.goto(projectsPage());
    expect(await guide().count()).toBe(0);
    await page.goto(overview);
    const [opened] = await Promise.all([
      context.waitForEvent("page"),
      page.getByRole("link", { name: "Star on GitHub" }).click(),
    ]);
    await opened.waitForLoadState();
    expect(opened.url()).toBe(REPOSITORY);
    await opened.close();
    expect(await page.locator("[data-star-note]").count()).toBe(0);
    await page.waitForLoadState("networkidle");
    await page.reload();
    expect(await page.locator("[data-star-note]").count()).toBe(0);
  }, 120_000);

  test("no page had a script error", () => {
    expect(problems).toEqual([]);
  });
});
