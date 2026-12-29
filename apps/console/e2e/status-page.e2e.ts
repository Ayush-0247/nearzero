import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { resolve } from "node:path";
import { STATUS_PAGE_TEXT } from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * The status page in the browser (spec 47), end to end. An owner sets it up in Settings (its old
 * address, from when it was in the main menu, leads there):
 * adds services through the dialog (with its search), names one, moves one, removes one, looks at
 * its preview, and publishes it with a title and an address (60.6). The services run on a pretend server whose runner
 * reports their containers, so the checks find them up; 20 days of history with one downtime
 * are written in, and the public page shows them as bars and a recent downtime, in Light and
 * Dark at 1440 and 375px, with no cookies. On the page's own domain only the page, its JSON and
 * its files answer. A member gets the no-access page.
 *
 *   bun test e2e/status-page.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …          (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4181 and 4481 and a database named nz_sp_….
 * Screenshots go to test-artifacts/status-page/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "status-page");
const OWNER = { email: "owner@example.com", password: "status-password-1" };
const DAY = 86_400_000;
const STATUS_HOST = "status.example.org";
/** The visitor's time zone, unlike the test's (UTC). */
const VISITOR_ZONE = "America/New_York";

function visitorClock(at: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: VISITOR_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at);
}

let stack: Stack;
let api: ApiSession;
let browser: Browser;
let workspace = "";
let server: FakeServer;
const services: Record<string, string> = {};
const problems: string[] = [];

async function sql<T>(run: (db: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(stack.env.DATABASE_URL as string);
  try {
    return await run(db);
  } finally {
    await db.close();
  }
}

function watch(page: Page, label: string): void {
  page.on("pageerror", (error) => problems.push(`${label}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of 4\d\d/.test(message.text())) {
      problems.push(`${label}: ${message.text()}`);
    }
  });
}

async function consolePage(
  theme: "light" | "dark" | "dusk",
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: theme, url: stack.consoleUrl },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  watch(page, `${theme} ${width}`);
  return { context, page };
}

async function settings(page: Page): Promise<void> {
  const response = await page.goto(
    `${stack.consoleUrl}/${workspace}/dashboard/settings/status-page`,
    {
      waitUntil: "load",
      timeout: 120_000,
    },
  );
  expect(response?.status()).toBe(200);
}

/** Nothing wider than the screen. */
async function sideways(page: Page, scope: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const wide: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) wide.push(`page ${root.scrollWidth}`);
    for (const element of document.querySelectorAll<HTMLElement>(`${selector}, ${selector} *`)) {
      if (element.offsetParent === null) continue;
      const box = element.getBoundingClientRect();
      if (box.width > 0 && (box.right > window.innerWidth + 0.5 || box.left < -0.5)) {
        wide.push(`${element.tagName.toLowerCase()}.${element.className} ${box.left}–${box.right}`);
      }
    }
    return wide;
  }, scope);
}

async function toast(page: Page, text: string): Promise<void> {
  await page.locator(".nz-toast", { hasText: text }).first().waitFor({ state: "visible" });
}

async function rowNames(page: Page): Promise<string[]> {
  return (await page.locator("[data-sp-service] .nz-sp-row-title").allTextContents()).map((name) =>
    name.trim(),
  );
}

/** Picks something from a service's ⋯ menu. */
async function rowMenu(page: Page, name: string, item: string): Promise<void> {
  await page.locator(`[data-sp-service="${services[name]}"] .nz-sp-row-actions > button`).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

/** A plain request with its own Host header, as a status page's own domain gets it. */
function onDomain(path: string): Promise<{ status: number; type: string; body: string }> {
  const url = new URL(stack.consoleUrl);
  return new Promise((done, fail) => {
    const asked = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path,
        method: "GET",
        headers: { host: STATUS_HOST, accept: "text/html,application/json" },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () =>
          done({
            status: response.statusCode ?? 0,
            type: String(response.headers["content-type"] ?? ""),
            body,
          }),
        );
      },
    );
    asked.on("error", fail);
    asked.end();
  });
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "status",
    controlPort: 4181,
    consolePort: 4481,
    databasePrefix: "nz_sp",
    env: { NEARZERO_PUBLIC_IP: "203.0.113.10" },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  workspace = (await api.call<{ workspace: { slug: string } }>("GET", "/workspace")).workspace.slug;
  server = await addFakeServer(stack.controlUrl, api, { name: "web-1" });
  const project = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "storefront" },
  );
  for (const [name, kind] of [
    ["website", "application"],
    ["checkout-api", "application"],
    ["cache", "redis"],
  ] as const) {
    const created = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${project.environmentId}/services`,
      { kind, name, serverId: server.id },
    );
    services[name] = created.service.id;
  }
  // Each runs on the pretend server, which reports its container as running.
  await sql(
    (db) => db`update service set status = 'running' where id in ${db(Object.values(services))}`,
  );
  for (const [name, id] of Object.entries(services)) {
    server.runner.containers.set(`c-${name}`, {
      id: `c-${name}`,
      name: `nz-${name}`,
      image: "example/app:1",
      labels: { "dev.nearzero.service": id, "dev.nearzero.managed": "true" },
      env: {},
      state: "running",
      exitCode: 0,
      startedAt: new Date().toISOString(),
      restartCount: 0,
      output: "",
      ports: [],
      files: [],
      createdAt: Date.now(),
    });
  }
  await server.runner.sendState();
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
});

describe("the status page (spec 47)", () => {
  test("an owner adds, labels, moves and removes services, then publishes", async () => {
    const { context, page } = await consolePage("light", 1440);
    try {
      // The old address, from the main menu, leads to Settings → Status page.
      await page.goto(`${stack.consoleUrl}/${workspace}/dashboard/status-page`, {
        waitUntil: "load",
      });
      expect(new URL(page.url()).pathname).toBe(`/${workspace}/dashboard/settings/status-page`);
      await settings(page);
      // The Settings entry, current; the main menu has no item for it any more.
      const item = page.locator('.nz-settings-links .nz-nav-item[aria-current="page"]:visible');
      expect((await item.textContent())?.trim()).toBe(STATUS_PAGE_TEXT.heading);
      expect(await page.locator('nav[aria-label="Main"] a[href$="/status-page"]').count()).toBe(0);
      expect((await page.locator("h1.nz-title").textContent())?.trim()).toBe("Status page");
      // One thing to do before the first service: add some (60.6).
      await page.locator(".nz-empty", { hasText: STATUS_PAGE_TEXT.noServicesTitle }).waitFor();
      expect(await page.locator("[data-sp-live], .nz-folds").count()).toBe(0);
      await page.screenshot({ path: `${SHOTS}/empty-light-1440.png`, fullPage: true });

      // Add services: search narrows the list; three are added.
      await page.locator('[data-dialog-open="nz-sp-add"]').first().click();
      const dialog = page.locator("#nz-sp-add");
      await dialog.waitFor({ state: "visible" });
      await dialog.locator("[data-sp-search]").fill("cache");
      // Each environment's copy shows, and nothing else.
      const shown = await dialog
        .locator("[data-sp-option]:visible")
        .evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.spOption ?? ""));
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.every((text) => text.startsWith("cache "))).toBe(true);
      await expect(
        dialog.locator(`[data-sp-pick][value="${services.cache}"]`).isVisible(),
      ).resolves.toBe(true);
      await dialog.locator("[data-sp-search]").fill("zzz");
      await dialog.locator("[data-sp-none]").waitFor({ state: "visible" });
      await dialog.locator("[data-sp-search]").fill("");
      for (const id of [services.website, services["checkout-api"], services.cache]) {
        await dialog.locator(`[data-sp-pick][value="${id}"]`).check();
      }
      expect((await dialog.locator("[data-sp-add-submit]").textContent())?.trim()).toBe(
        "Add 3 services",
      );
      await page.screenshot({ path: `${SHOTS}/add-light-1440.png` });
      await dialog.locator("[data-sp-add-submit]").click();
      await toast(page, STATUS_PAGE_TEXT.servicesSaved);
      await dialog.waitFor({ state: "hidden" });
      // Added in the order the dialog lists them, once the page has read itself again.
      await page.locator("[data-sp-service]").nth(2).waitFor();
      await expect(rowNames(page)).resolves.toEqual(["cache", "checkout-api", "website"]);

      // They're checked as they're added: up in the same moment, nobody waits for the next minute.
      await page
        .locator(`[data-sp-service="${services.website}"] .nz-sp-row-state`, { hasText: "Up" })
        .waitFor();

      // The name visitors see, from the service's menu.
      await rowMenu(page, "website", "Change name");
      await page.locator("#nz-sp-label-field").fill("Website");
      await page.getByRole("button", { name: "Save name" }).click();
      await toast(page, STATUS_PAGE_TEXT.labelSaved);
      await page
        .locator(`[data-sp-service="${services.website}"][data-sp-label="Website"]`)
        .waitFor();

      // Move checkout-api up, then remove cache, which asks first.
      await rowMenu(page, "checkout-api", "Move up");
      await page
        .locator("[data-sp-service]")
        .first()
        .and(page.locator(`[data-sp-service="${services["checkout-api"]}"]`))
        .waitFor();
      await expect(rowNames(page)).resolves.toEqual(["checkout-api", "cache", "Website"]);
      await rowMenu(page, "cache", "Remove from the page");
      const removal = page.locator("#nz-sp-remove");
      expect(await removal.textContent()).toContain("stop seeing cache");
      await removal.getByRole("button", { name: "Remove", exact: true }).click();
      await page.locator(`[data-sp-service="${services.cache}"]`).waitFor({ state: "detached" });
      await expect(rowNames(page)).resolves.toEqual(["checkout-api", "Website"]);
      // What each one checks.
      expect(
        (
          await page
            .locator(
              `[data-sp-service="${services.website}"] .nz-sp-row-main [data-infotip-bubble]`,
            )
            .textContent()
        )?.trim(),
      ).toBe("Checks that its containers run");

      // Its title and address name, in the closed part below.
      const details = page.locator("#nz-sp-fold-page");
      await details.locator("summary").click();
      const save = details.getByRole("button", { name: "Save" });
      await page.locator("#nz-sp-title").fill("Acme");
      await page.locator("#nz-sp-slug").fill("acme");
      await save.click();
      await toast(page, STATUS_PAGE_TEXT.saved);
      // A bad address name is refused under its field.
      await page.locator("#nz-sp-slug").fill("Not OK");
      await save.click();
      const slugError = page.locator("#nz-sp-slug-error");
      await slugError.waitFor({ state: "visible" });
      expect((await slugError.textContent())?.trim()).toBe(STATUS_PAGE_TEXT.slugInvalid);
      await page.locator("#nz-sp-slug").fill("acme");

      // Before it's public, its address shows it to the owner and says so, and to nobody else.
      expect(await page.locator('[data-sp-live="private"]').textContent()).toContain(
        STATUS_PAGE_TEXT.privateLabel,
      );
      const [preview] = await Promise.all([
        context.waitForEvent("page"),
        page.locator("[data-sp-preview]").click(),
      ]);
      await preview.waitForLoadState("load");
      expect(new URL(preview.url()).pathname).toBe("/status/acme");
      expect(await preview.locator("[data-status-note]").textContent()).toContain(
        STATUS_PAGE_TEXT.previewNote,
      );
      expect(await preview.locator('meta[name="robots"]').getAttribute("content")).toBe("noindex");
      expect((await preview.locator("[data-status-title]").textContent())?.trim()).toBe("Acme");
      expect(await preview.locator("[data-status-note] a").getAttribute("href")).toBe(
        `/${workspace}/dashboard/settings/status-page`,
      );
      await preview.close();
      const visitor = await browser.newContext();
      try {
        const missing = await visitor.newPage();
        const answer = await missing.goto(`${stack.consoleUrl}/status/acme`);
        expect(answer?.status()).toBe(404);
        await missing.getByRole("heading", { name: STATUS_PAGE_TEXT.missingTitle }).waitFor();
        expect(await missing.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
          "/sign-in?next=%2Fstatus%2Facme",
        );
        // It reads the same as an address that never had a page, and names nothing.
        const words = async () => (await missing.locator("main").textContent())?.trim() ?? "";
        const unpublished = await words();
        expect(unpublished).toContain(STATUS_PAGE_TEXT.missingText);
        const none = await missing.goto(`${stack.consoleUrl}/status/nobody-here`);
        expect(none?.status()).toBe(404);
        expect(await words()).toBe(unpublished);
        const data = await visitor.request.get(`${stack.consoleUrl}/status/acme.json`);
        expect(data.status()).toBe(404);
      } finally {
        await visitor.close();
      }

      // One button publishes it, and leaves what isn't saved yet in its field.
      await page.locator("#nz-sp-title").fill("Acme, half written");
      await page.locator("[data-sp-publish] button").click();
      await toast(page, STATUS_PAGE_TEXT.published);
      const open = page.locator("[data-sp-open]");
      await open.waitFor({ state: "visible" });
      expect(await open.getAttribute("href")).toMatch(/\/status\/acme$/);
      expect(await open.getAttribute("target")).toBe("_blank");
      expect(await page.locator("#nz-sp-title").inputValue()).toBe("Acme, half written");
      await page.locator("#nz-sp-title").fill("Acme");
      await page.screenshot({ path: `${SHOTS}/public-light-1440.png`, fullPage: true });
    } finally {
      await context.close();
    }
  }, 180_000);

  test("what's typed elsewhere stays, and someone else's change isn't undone", async () => {
    const { context, page } = await consolePage("light", 1440);
    try {
      await settings(page);
      await page.locator("#nz-sp-fold-page summary").click();
      await page.locator("#nz-sp-title").fill("A title being written");
      // Moved and renamed one after the other: both count, and the open part stays open.
      await rowMenu(page, "checkout-api", "Move down");
      await page
        .locator("[data-sp-service]")
        .first()
        .and(page.locator(`[data-sp-service="${services.website}"]`))
        .waitFor();
      // The keyboard goes on from the menu that was used.
      await page
        .locator(
          `[data-sp-service="${services["checkout-api"]}"] .nz-sp-row-actions > button:focus`,
        )
        .waitFor();
      await rowMenu(page, "checkout-api", "Change name");
      await page.locator("#nz-sp-label-field").fill("Checkout  API");
      await page.locator("#nz-sp-label-field").press("Enter");
      await page
        .locator(`[data-sp-service="${services["checkout-api"]}"][data-sp-label="Checkout API"]`)
        .waitFor();
      expect(await page.locator("#nz-sp-title").inputValue()).toBe("A title being written");
      expect(await page.locator("#nz-sp-title").isVisible()).toBe(true);
      // Emptied, it's the service's own name again.
      await rowMenu(page, "checkout-api", "Change name");
      expect(await page.locator("#nz-sp-label-field").inputValue()).toBe("Checkout API");
      await page.locator("#nz-sp-label-field").fill("");
      await page.locator("#nz-sp-label-field").press("Enter");
      await page
        .locator(`[data-sp-service="${services["checkout-api"]}"][data-sp-label=""]`)
        .waitFor();
      // A page opened before someone else's change can't undo it: it says so and shows the list.
      await rowMenu(page, "checkout-api", "Remove from the page");
      await api.call("PUT", "/status-page/services", {
        services: [
          { serviceId: services.website, label: "Website" },
          { serviceId: services["checkout-api"], label: null },
          { serviceId: services.cache, label: null },
        ],
      });
      const removal = page.locator("#nz-sp-remove");
      await removal.getByRole("button", { name: "Remove", exact: true }).click();
      await toast(page, STATUS_PAGE_TEXT.servicesChanged);
      await page.locator(`[data-sp-service="${services.cache}"]`).waitFor();
      await expect(rowNames(page)).resolves.toEqual(["Website", "checkout-api", "cache"]);
      expect(await page.locator("#nz-sp-title").inputValue()).toBe("A title being written");
      // Removed, the keyboard goes on from the service beside it.
      await rowMenu(page, "cache", "Remove from the page");
      await removal.getByRole("button", { name: "Remove", exact: true }).click();
      await page.locator(`[data-sp-service="${services.cache}"]`).waitFor({ state: "detached" });
      await page
        .locator(
          `[data-sp-service="${services["checkout-api"]}"] .nz-sp-row-actions > button:focus`,
        )
        .waitFor();
      await rowMenu(page, "checkout-api", "Move up");
      await page
        .locator("[data-sp-service]")
        .first()
        .and(page.locator(`[data-sp-service="${services["checkout-api"]}"]`))
        .waitFor();
    } finally {
      await context.close();
    }
  }, 180_000);

  test("a service that goes down shows it on the open page by itself (spec 60.6)", async () => {
    const { context, page } = await consolePage("light", 1440);
    const row = page.locator(`[data-sp-service="${services.website}"] .nz-sp-row-state`);
    const set = (state: string, cause: string | null) =>
      sql(
        (db) =>
          db`update status_page_service set state = ${state}, cause = ${cause} where service_id = ${services.website ?? ""}`,
      );
    try {
      await settings(page);
      await row.filter({ hasText: "Up" }).waitFor();
      await set("down", "Answered 502");
      // The page asks when it is looked at again, and twice a minute.
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await row.filter({ hasText: "Answered 502" }).waitFor();
      expect(await row.locator('[data-status="fail"]').count()).toBe(1);
    } finally {
      await set("up", null);
      await context.close();
    }
  }, 120_000);

  test("the checks find them up; history shows as bars and recent downtime", async () => {
    // Wait for a check: the runner says the containers run.
    const deadline = Date.now() + 150_000;
    for (;;) {
      const rows = await sql(
        (db) =>
          db`select state from status_page_service where workspace_id = (select id from workspace limit 1)`,
      );
      if (rows.length > 0 && rows.every((row: { state: string }) => row.state === "up")) break;
      if (Date.now() > deadline) throw new Error(`no check found them up: ${JSON.stringify(rows)}`);
      await server.runner.sendState();
      await Bun.sleep(2_000);
    }
    // 20 days of history: checkout-api was down for 12 minutes 3 days ago.
    const now = Date.now();
    const started = new Date(now - 3 * DAY);
    started.setHours(14, 2, 0, 0);
    const ended = new Date(started.getTime() + 12 * 60_000);
    await sql(async (db) => {
      await db`update status_page_service set first_checked_at = ${new Date(now - 20 * DAY)}`;
      await db`insert into status_downtime (service_id, started_at, ended_at, cause)
        values (${services["checkout-api"]}, ${started}, ${ended}, 'Answered 502')`;
    });

    for (const scheme of ["light", "dark"] as const) {
      for (const width of [1440, 375]) {
        // A visitor in another time zone sees the times in theirs.
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme: scheme,
          timezoneId: VISITOR_ZONE,
        });
        try {
          const page = await context.newPage();
          watch(page, `public ${scheme} ${width}`);
          const response = await page.goto(`${stack.consoleUrl}/status/acme`, {
            waitUntil: "load",
          });
          expect(response?.status()).toBe(200);
          expect(await page.locator("html").getAttribute("data-tone")).toBe(scheme);
          expect((await page.locator("[data-status-title]").textContent())?.trim()).toBe("Acme");
          expect((await page.locator("[data-status-overall]").textContent())?.trim()).toBe(
            "All services are up",
          );
          expect(
            (await page.locator(".nz-statuspage-name").allTextContents()).map((name) =>
              name.trim(),
            ),
          ).toEqual(["checkout-api", "Website"]);
          const bars = page.locator(".nz-statuspage-service").first().locator(".nz-statuspage-bar");
          expect(await bars.count()).toBe(90);
          expect(await bars.locator("visible=true").count()).toBe(width < 640 ? 30 : 90);
          const minor = page.locator(
            '.nz-statuspage-service >> nth=0 >> .nz-statuspage-bar[data-tone="minor"]',
          );
          expect(await minor.count()).toBe(1);
          expect(await minor.getAttribute("aria-label")).toMatch(/: down 12 minutes$/);
          const incident = page.locator(".nz-statuspage-incident").first();
          expect(
            (await incident.locator(".nz-statuspage-incident-title").textContent())?.trim(),
          ).toBe("checkout-api was down for 12 minutes");
          expect(
            (await incident.locator(".nz-statuspage-incident-meta").textContent())?.trim(),
          ).toMatch(
            new RegExp(`${visitorClock(started)} to ${visitorClock(ended)} · Answered 502$`),
          );
          expect((await page.locator("[data-status-checked]").textContent())?.trim()).toMatch(
            /^Checked every minute\. Last checked /,
          );
          // A day's label shows over its bar on hover (desktop) or focus.
          if (width >= 640) {
            await minor.hover();
            await page.locator("[data-status-tip]").waitFor({ state: "visible" });
            expect(await page.locator("[data-status-tip]").textContent()).toMatch(
              /down 12 minutes/,
            );
          }
          expect(await sideways(page, ".nz-statuspage")).toEqual([]);
          expect(await context.cookies()).toEqual([]);
          await page.screenshot({ path: `${SHOTS}/public-${scheme}-${width}.png`, fullPage: true });
          // The page's data.
          const data = await (await fetch(`${stack.consoleUrl}/status/acme.json`)).json();
          expect(data.page.services.map((item: { name: string }) => item.name)).toEqual([
            "checkout-api",
            "Website",
          ]);
        } finally {
          await context.close();
        }
      }
    }
  }, 240_000);

  test("the settings in every theme, and at phone width", async () => {
    for (const theme of ["light", "dark", "dusk"] as const) {
      for (const width of [1440, 375]) {
        const { context, page } = await consolePage(theme, width);
        try {
          await settings(page);
          await page.locator("[data-sp-service]").first().waitFor();
          expect(await page.locator("[data-sp-service] .nz-pill").count()).toBeGreaterThan(0);
          expect(await sideways(page, "[data-status-settings]")).toEqual([]);
          await page.screenshot({
            path: `${SHOTS}/settings-${theme}-${width}.png`,
            fullPage: true,
          });
        } finally {
          await context.close();
        }
      }
    }
  }, 240_000);

  test("on its own domain only the page, its data and its files answer", async () => {
    await sql((db) => db`update status_page set hostname = ${STATUS_HOST}`);
    const page = await onDomain("/");
    expect(page.status).toBe(200);
    expect(page.type).toContain("text/html");
    expect(page.body).toContain("Acme");
    expect(page.body).toContain('data-status-json="/status.json"');
    const json = await onDomain("/status.json");
    expect(json.status).toBe(200);
    expect(JSON.parse(json.body).page.title).toBe("Acme");
    const asset = /\/_astro\/[^"']+\.css/.exec(page.body)?.[0];
    expect(asset).toBeTruthy();
    expect((await onDomain(asset as string)).status).toBe(200);
    for (const path of [
      "/api/v1/health",
      "/api/v1/workspace",
      `/${workspace}/dashboard`,
      "/sign-in",
      "/status/acme",
      "/status/acme.json",
    ]) {
      const answer = await onDomain(path);
      expect(`${path} ${answer.status}`).toBe(`${path} 404`);
      expect(answer.body).not.toContain("Sign in");
    }
    // A workspace named "status" before the word was reserved still has its dashboard.
    const dashboard = await fetch(`${stack.consoleUrl}/status/dashboard`, { redirect: "manual" });
    expect(dashboard.headers.get("location")).toBe("/status/dashboard/agent");
    expect((await onDomain("/status/dashboard")).status).toBe(404);
    // Unpublished: the domain shows nothing at all.
    await sql((db) => db`update status_page set published = false`);
    await Bun.sleep(31_000);
    expect((await onDomain("/")).status).toBe(404);
    expect((await fetch(`${stack.consoleUrl}/status/acme`)).status).toBe(404);
    await sql((db) => db`update status_page set published = true, hostname = null`);
  }, 120_000);

  test("the page has no errors in the console", () => {
    expect(problems).toEqual([]);
  });
});
