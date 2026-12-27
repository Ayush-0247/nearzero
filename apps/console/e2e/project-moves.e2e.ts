import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { MOVING_REFUSAL, type MovePlan } from "@nearzero/shared";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { FakeData } from "../../control/test/support/fake-data.ts";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Moving a project to another workspace in the console (spec 55.6), against a running control
 * plane whose servers' runners are pretend ones that hold data:
 * - the project's menu has Move to another workspace; the dialog says what happens to each
 *   server, asks again when a choice changes, and starts only once the name is typed;
 * - it shows each service on its way, can be closed and opened again, and meanwhile the
 *   project's pages say that nothing can change;
 * - cancelling, and a copy that fails, leave everything as it was;
 * - a move that ends with its dialog closed says so on whatever page is open, and never closes
 *   another dialog to do it;
 * - at the end it opens the project in the other workspace;
 * - at 375px in every theme nothing scrolls sideways.
 *
 *   bun test e2e/project-moves.e2e.ts --timeout=900000  (builds the console first)
 *   E2E_SKIP_BUILD=1 bun test …                         (runs the build already made)
 *
 * Needs the development PostgreSQL; uses ports 4194 and 4494 (or NEARZERO_TEST_CONTROL_PORT and
 * NEARZERO_TEST_CONSOLE_PORT) and a database nz_mv_…. Screenshots go to
 * test-artifacts/project-moves/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const BUILD = "test-artifacts/project-moves-build";
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "project-moves");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const THEMES = ["light", "dark", "dusk"] as const;
const MB = 1024 * 1024;

let stack: Stack;
let api: ApiSession;
let studio: ApiSession;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let first: FakeServer;
let second: FakeServer;
let oldData: FakeData;
let newData: FakeData;
const shop = { id: "", environmentId: "", web: "", db: "" };
const problems: string[] = [];

const dialog = () => page.locator("#nz-move-project");
const text = async (selector: string) =>
  ((await dialog().locator(selector).textContent()) ?? "").trim();

async function deployed(serviceId: string): Promise<void> {
  const { deployment } = await api.call<{ deployment: { id: string } }>(
    "POST",
    `/services/${serviceId}/deployments`,
    {},
  );
  const deadline = Date.now() + 60_000;
  for (;;) {
    const answer = await api.call<{ deployment: { status: string; error: string | null } }>(
      "GET",
      `/deployments/${deployment.id}`,
    );
    if (answer.deployment.status === "active") return;
    if (Date.now() > deadline || answer.deployment.error) {
      throw new Error(`${answer.deployment.status}: ${answer.deployment.error ?? "too slow"}`);
    }
    await Bun.sleep(200);
  }
}

async function open(target: Page, path: string): Promise<void> {
  const response = await target.goto(`${stack.consoleUrl}${path}`, { waitUntil: "load" });
  expect(response?.status()).toBe(200);
}

/** Opens the project's menu on the Projects page and picks an entry. */
async function pick(target: Page, entry: string): Promise<void> {
  await target.getByRole("button", { name: "Actions for storefront" }).click();
  await target.getByRole("menuitem", { name: entry, exact: true }).click();
  await target.locator("#nz-move-project").waitFor({ state: "visible" });
}

/** The plan is up to date with the choices: nothing is being checked any more. */
async function planned(target: Page = page): Promise<void> {
  await target.locator("[data-move-plan]").waitFor({ state: "visible" });
  await target.locator("[data-move-busy]").waitFor({ state: "hidden" });
}

async function shot(target: Page, name: string): Promise<void> {
  await target.evaluate(async () => {
    const ending = document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.all(ending.map((animation) => animation.finished.catch(() => undefined)));
  });
  await target.screenshot({ path: resolve(SHOTS, name) });
}

/** Holds the next copies until the returned function is called. */
function holdCopies(): () => void {
  let release = () => {};
  newData.gate = new Promise((done) => {
    release = () => {
      newData.gate = null;
      done();
    };
  });
  return release;
}

async function startCopy(): Promise<void> {
  await open(page, "/acme/dashboard/projects");
  await pick(page, "Move to another workspace");
  await planned();
  await dialog()
    .getByLabel(/^old-1/)
    .selectOption({ label: "Copy to new-1" });
  await planned();
  await dialog().getByLabel("Type storefront to confirm").fill("storefront");
  await dialog().getByRole("button", { name: "Move project" }).click();
  await dialog().locator("[data-move-run]").waitFor({ state: "visible" });
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun --bun astro build --outDir ${BUILD}`
      .cwd(CONSOLE_ROOT)
      .env({ ...process.env, ASTRO_TELEMETRY_DISABLED: "1" })
      .quiet();
  }
  stack = await startStack({
    console: "built",
    consoleEntry: `./${BUILD}/server/entry.mjs`,
    label: "project-moves",
    databasePrefix: "nz_mv",
    controlPort: 4194,
    consolePort: 4494,
    env: { NEARZERO_DNS_RESOLVERS: "127.0.0.1:9" },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  first = await addFakeServer(stack.controlUrl, api, { name: "old-1" });
  const project = await api.call<{ project: { id: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "storefront", description: "The shop" },
  );
  shop.id = project.project.id;
  shop.environmentId = project.environmentId;
  for (const [kind, name] of [
    ["postgres", "db"],
    ["application", "web"],
  ] as const) {
    const { service } = await api.call<{ service: { id: string } }>(
      "POST",
      `/environments/${shop.environmentId}/services`,
      {
        kind,
        name,
        serverId: first.id,
        settings: kind === "application" ? { servicePort: 3000 } : {},
      },
    );
    shop[name] = service.id;
  }
  await api.call("PUT", `/services/${shop.web}/source`, {
    type: "git",
    url: "https://git.example.test/acme/web.git",
    branch: "main",
  });
  await api.call("PATCH", `/services/${shop.web}/deploy-settings`, { stabilitySeconds: 0 });
  await api.call("PUT", `/services/${shop.web}/mounts`, {
    mounts: [{ type: "volume", name: "uploads", containerPath: "/srv/uploads" }],
  });
  oldData = new FakeData(first.runner);
  await deployed(shop.db);
  await deployed(shop.web);
  for (const [name, bytes] of [...first.runner.volumes.keys()].map(
    (name, index) => [name, index === 0 ? 812 * MB : 146 * MB] as const,
  )) {
    oldData.data.set(name, { text: `what ${name} holds`, moveId: null, bytes });
  }

  // The other workspace, with a server of its own, in a session of its own.
  studio = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  const made = await studio.call<{ workspace: { id: string } }>("POST", "/workspaces", {
    name: "Studio",
  });
  await studio.call("POST", `/workspaces/${made.workspace.id}/switch`);
  second = await addFakeServer(stack.controlUrl, studio, { name: "new-1" });
  newData = new FakeData(second.runner);
  newData.freeBytes = 60_000 * MB;

  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: "dusk", url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text())) {
      problems.push(`console error: ${message.text()}`);
    }
  });
}, 900_000);

afterAll(async () => {
  await browser?.close();
  await first?.close();
  await second?.close();
  await stack?.stop();
});

describe("Move to another workspace (spec 55.6)", () => {
  test("the dialog says what happens, for each choice", async () => {
    await open(page, "/acme/dashboard/projects");
    await pick(page, "Move to another workspace");
    // The only other workspace is chosen already, and the server proposes to come along.
    await planned();
    expect(await dialog().getByLabel("Workspace").locator("option:checked").textContent()).toBe(
      "Studio",
    );
    const server = dialog().getByLabel(/^old-1/);
    expect(await server.locator("option").allTextContents()).toEqual([
      "The server moves too",
      "Copy to new-1",
    ]);
    expect(await text("[data-move-summary]")).toBe(
      "Its 2 services move with their servers and keep running.",
    );
    expect(await dialog().locator("[data-move-delete-row]").isVisible()).toBe(false);
    await shot(page, "bring.png");

    await server.selectOption({ label: "Copy to new-1" });
    await planned();
    expect(await text("[data-move-summary]")).toBe(
      "Everything stops while its data is copied (958.0 MB), then starts in Studio.",
    );
    expect(await dialog().locator("[data-move-delete-row]").isVisible()).toBe(true);
    const go = dialog().getByRole("button", { name: "Move project" });
    expect(await go.isDisabled()).toBe(true);
    await dialog().getByLabel("Type storefront to confirm").fill("Storefront");
    expect(await go.isDisabled()).toBe(true);
    await dialog().getByLabel("Type storefront to confirm").fill("storefront");
    expect(await go.isEnabled()).toBe(true);
    await shot(page, "copy.png");
    await dialog().getByRole("button", { name: "Cancel" }).click();
    await dialog().waitFor({ state: "hidden" });
  });

  test("every theme, and a phone", async () => {
    await Promise.all(
      THEMES.flatMap((theme) =>
        ([1280, 375] as const).map(async (width) => {
          const own = await browser.newContext({ viewport: { width, height: 812 } });
          try {
            await own.addCookies([
              { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
              { name: "nz_theme", value: theme, url: stack.consoleUrl },
            ]);
            const target = await own.newPage();
            await open(target, "/acme/dashboard/projects");
            await pick(target, "Move to another workspace");
            await planned(target);
            const box = target.locator("#nz-move-project");
            await box.getByLabel(/^old-1/).selectOption({ label: "Copy to new-1" });
            await planned(target);
            await box.locator("[data-move-changes] summary").click();
            await shot(target, `${theme}-${width}.png`);
            expect(
              await target.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
              ),
            ).toBe(0);
          } finally {
            await own.close();
          }
        }),
      ),
    );
  });

  test("a copy that fails says why and leaves everything running", async () => {
    newData.refuses.push("This server's disk is full.");
    await startCopy();
    await dialog().getByRole("button", { name: "Try again" }).waitFor({ timeout: 60_000 });
    expect(await text(".nz-dialog-title")).toBe("storefront wasn't moved");
    expect(await text("[data-move-message]")).toBe("Nothing was moved.");
    expect(await text("[data-move-detail]")).toContain("This server's disk is full.");
    await shot(page, "failed.png");
    await dialog().getByRole("button", { name: "Close" }).click();
    const { service } = await api.call<{ service: { status: string } }>(
      "GET",
      `/services/${shop.web}`,
    );
    expect(service.status).toBe("running");
  });

  test("it can be cancelled while it copies", async () => {
    const release = holdCopies();
    await startCopy();
    await dialog().getByText("Copying…").first().waitFor({ timeout: 60_000 });
    await dialog().getByRole("button", { name: "Cancel the move" }).click();
    await dialog().getByRole("button", { name: "Cancelling…" }).waitFor();
    release();
    await dialog().getByText("The move was cancelled. Nothing was moved.").waitFor({
      timeout: 60_000,
    });
    await dialog().getByRole("button", { name: "Close" }).click();
    await page.locator("[data-project-card]").getByText("2 services").waitFor();
  });

  test("a workspace that can't take it says why, and a server's copy is chosen, not assumed", async () => {
    const targets = `**/projects/${shop.id}/move-targets`;
    await page.route(targets, async (route) => {
      const answer = await route.fetch();
      const body = (await answer.json()) as { targets: { refusal: string | null }[] };
      for (const target of body.targets) target.refusal = "Studio asks for single sign-on.";
      await route.fulfill({ response: answer, json: body });
    });
    await open(page, "/acme/dashboard/projects");
    await pick(page, "Move to another workspace");
    await dialog().getByLabel("Workspace").selectOption({ label: "Studio" });
    await dialog().getByText("Studio asks for single sign-on.").waitFor();
    expect(await dialog().locator("[data-move-plan]").isVisible()).toBe(false);
    expect(await dialog().getByRole("button", { name: "Move project" }).isDisabled()).toBe(true);
    await dialog().getByRole("button", { name: "Cancel" }).click();
    await page.unroute(targets);

    // One server that can't come along, and more than one to copy it to.
    const plans = `**/projects/${shop.id}/move-plan`;
    await page.route(plans, async (route) => {
      const answer = await route.fetch();
      const body = (await answer.json()) as { plan: MovePlan };
      const { plan } = body;
      if (plan.servers[0]?.way === "bring") {
        Object.assign(plan.servers[0], { way: null, bringRefusal: "It also runs other projects." });
        plan.blockers = ["Choose what happens to old-1."];
        plan.canMove = false;
      }
      await route.fulfill({ response: answer, json: body });
    });
    await pick(page, "Move to another workspace");
    await planned();
    const server = dialog().getByLabel(/^old-1/);
    expect(await server.locator("option:checked").textContent()).toBe("Choose a server");
    await dialog().getByText("Choose what happens to old-1.").waitFor();
    await server.selectOption({ label: "Copy to new-1" });
    await planned();
    expect(await dialog().getByText("Choose what happens to old-1.").count()).toBe(0);
    await dialog().getByRole("button", { name: "Cancel" }).click();
    await page.unroute(plans);
  });

  test("closed and on another page, how it ended is still told", async () => {
    const release = holdCopies();
    newData.refuses.push("This server's disk is full.");
    await startCopy();
    await dialog().getByText("Copying…").first().waitFor({ timeout: 60_000 });
    // The button that had the focus is gone; the dialog keeps it.
    expect(
      await page.evaluate(() => document.activeElement?.closest("#nz-move-project") !== null),
    ).toBe(true);
    await dialog().getByRole("button", { name: "Close" }).click();
    await page.locator("[data-project-card]").getByText("Moving to another workspace").waitFor();
    await page.getByRole("link", { name: "Servers", exact: true }).first().click();
    await page.waitForURL("**/acme/dashboard/servers");
    release();
    const said = page.locator(".nz-toast", { hasText: "This server's disk is full." });
    await said.waitFor({ timeout: 60_000 });
    expect(await said.textContent()).toContain("storefront: Nothing was moved.");
    expect(await said.count()).toBe(1);
  });

  test("one that ends leaves an open dialog, and what is typed in it, alone", async () => {
    const release = holdCopies();
    newData.refuses.push("This server's disk is full.");
    await startCopy();
    await dialog().getByText("Copying…").first().waitFor({ timeout: 60_000 });
    await dialog().getByRole("button", { name: "Close" }).click();
    const card = page.locator("[data-project-card]");
    await card.getByText("Moving to another workspace").waitFor();
    await page.getByRole("button", { name: "Create project" }).first().click();
    const other = page.locator("dialog[open]");
    await other.getByLabel("Name", { exact: true }).fill("Second shop");
    release();
    await page.locator(".nz-toast", { hasText: "This server's disk is full." }).waitFor({
      timeout: 60_000,
    });
    await Bun.sleep(500);
    expect(await other.getByLabel("Name", { exact: true }).inputValue()).toBe("Second shop");
    await page.keyboard.press("Escape");
    // Closed, the page catches up.
    await card.getByText("Moving to another workspace").waitFor({ state: "hidden" });
    await card.getByText("2 services").waitFor();
  });

  test("it can be closed and followed again, and ends in the other workspace", async () => {
    const release = holdCopies();
    await startCopy();
    await dialog().getByText("Copying…").first().waitFor({ timeout: 60_000 });
    await shot(page, "running.png");
    await dialog().getByRole("button", { name: "Close" }).click();
    await dialog().waitFor({ state: "hidden" });

    await open(page, "/acme/dashboard/projects");
    await page.locator("[data-project-card]").getByText("Moving to another workspace").waitFor();
    await shot(page, "card.png");
    for (const path of ["", "/services", `/services/${shop.web}`]) {
      await open(page, `/acme/dashboard/projects/${shop.id}/${shop.environmentId}${path}`);
      await page.locator(".nz-moving").getByText(MOVING_REFUSAL).waitFor();
    }
    await shot(page, "service.png");
    await page.getByRole("button", { name: "Show the move" }).click();
    await dialog().getByText("Copying…").first().waitFor();
    release();
    const go = dialog().getByRole("button", { name: "Open it in Studio" });
    await go.waitFor({ timeout: 90_000 });
    expect(await text("[data-move-message]")).toBe("storefront is in Studio now.");
    expect(await dialog().getByText("Moved", { exact: true }).count()).toBe(2);
    await shot(page, "done.png");
    await go.click();
    await page.waitForURL(`**/studio/dashboard/projects/${shop.id}/**`, { timeout: 60_000 });
    await page.getByRole("link", { name: "web" }).first().waitFor();
    expect(await page.locator(".nz-moving").count()).toBe(0);
    expect(second.runner.serviceContainers(shop.web).length).toBe(1);
    expect(first.runner.serviceContainers(shop.web).length).toBe(0);
  });

  test("no script failed on the way", () => {
    expect(problems).toEqual([]);
  });
});
