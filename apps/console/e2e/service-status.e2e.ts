import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { NEARZERO_LABELS, SERVER_RESTART_TEXT } from "@nearzero/shared";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { projectPath, servicePath } from "../src/lib/routes.ts";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * A service that goes down says so (spec 5.2), and a server's restart brings back what ran
 * (46.7), in the browser against a pretend server:
 * - its card, the list and its own page turn from Running to Down with no reload, Start appears
 *   in its menu only then, and starts its container;
 * - the restart's dialog names the services and other containers that stop and start again, in
 *   every theme on a phone and a desktop;
 * - while the server restarts its services say so, and everything that ran is started again;
 * - a long list of names ends in a button that shows the rest;
 * - a Compose service's own page says it too, and its Containers table keeps up.
 *
 *   bun test e2e/service-status.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …             (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4199 and 4499 and a database named nz_ss_….
 * Screenshots go to test-artifacts/service-status/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "service-status");
const OWNER = { email: "owner@example.com", password: "service-status-1" };
type Theme = "light" | "dark" | "dusk";

let stack: Stack;
let api: ApiSession;
let browser: Browser;
let workspace = "";
let server: FakeServer;
let environment = { project: "", id: "" };
const services: Record<string, string> = {};
const problems: string[] = [];
let boot = 1;

async function newPage(
  theme: Theme,
  width: number,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: theme, url: stack.consoleUrl },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => problems.push(`${theme} ${width}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/status of 4\d\d/.test(message.text())) {
      problems.push(`${theme} ${width}: ${message.text()}`);
    }
  });
  return { context, page };
}

async function open(page: Page, path: string): Promise<void> {
  const response = await page.goto(`${stack.consoleUrl}${path}`, {
    waitUntil: "load",
    timeout: 120_000,
  });
  expect(response?.status()).toBe(200);
  // Gone with any reload: what follows has to happen on this very page.
  await page.evaluate(() => {
    (window as unknown as { nzSame: boolean }).nzSame = true;
  });
}

const same = (page: Page) =>
  page.evaluate(() => (window as unknown as { nzSame?: boolean }).nzSame === true);

const status = (page: Page, name: string) =>
  page.locator(`[data-service-status="${services[name]}"]:visible`).first();

async function says(page: Page, name: string, text: string, tone: string): Promise<void> {
  await status(page, name).filter({ hasText: text }).waitFor();
  expect((await status(page, name).textContent())?.trim()).toBe(text);
  expect(await status(page, name).getAttribute("data-status")).toBe(tone);
}

function container(name: string, labels: Record<string, string>): void {
  server.runner.containers.set(`c-${name}`.padEnd(64, "0"), {
    id: `c-${name}`.padEnd(64, "0"),
    name,
    image: "example/app:1",
    labels,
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

const box = (name: string) => server.runner.containers.get(`c-${name}`.padEnd(64, "0"));

async function set(name: string, state: "running" | "exited"): Promise<void> {
  const item = box(name);
  if (item) {
    item.state = state;
    // It crashed: a stack's container that ends well has done its job.
    item.statusText = state === "exited" ? "Exited (1) 1 second ago" : undefined;
  }
  await server.runner.sendState();
}

/** A service whose deploy went live, as far as Nearzero and the pretend server know. */
async function service(
  name: string,
  kind: string,
  parts: string[],
  settings?: Record<string, unknown>,
): Promise<void> {
  const created = await api.call<{ service: { id: string } }>(
    "POST",
    `/environments/${environment.id}/services`,
    { kind, name, serverId: server.id, ...(settings ? { settings } : {}) },
  );
  const id = created.service.id;
  services[name] = id;
  const db = new SQL(stack.env.DATABASE_URL as string);
  const rows = await db`
    insert into deployment (workspace_id, service_id, project_id, environment_id, service_kind,
      service_name, app_name, project_name, environment_name, server_name, server_id, status,
      trigger, title, started_at, finished_at)
    select p.workspace_id, s.id, p.id, s.environment_id, s.kind, s.name, s.app_name, p.name,
      'development', 'Norwood', s.server_id, 'active', 'manual', 'Manual deployment', now(), now()
    from service s join environment e on e.id = s.environment_id
      join project p on p.id = e.project_id
    where s.id = ${id}
    returning id`;
  await db`update service set status = 'running' where id = ${id}`;
  await db.close();
  for (const part of parts) {
    container(name.toLowerCase() + part, {
      [NEARZERO_LABELS.service]: id,
      [NEARZERO_LABELS.managed]: "true",
      [NEARZERO_LABELS.deployment]: (rows[0] as { id: string }).id,
      ...(part ? { "com.docker.compose.service": part.slice(1) } : {}),
    });
  }
}

/** The dialog that restarts the server, opened as its button on the card does. */
async function restartDialog(page: Page) {
  await page.evaluate((id) => {
    // The button is there only while updates wait for a restart; the dialog is the same.
    const button = document.createElement("button");
    button.dataset.serverRestart = id;
    button.dataset.serverName = "Norwood";
    document.body.append(button);
    button.click();
    button.remove();
  }, server.id);
  const ask = page.locator("#nz-server-restart");
  await ask.locator("[data-restart-plan]").waitFor({ state: "visible" });
  return ask;
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "svcstat",
    controlPort: 4199,
    consolePort: 4499,
    databasePrefix: "nz_ss",
    env: { NEARZERO_PUBLIC_IP: "203.0.113.10" },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  await api.call("POST", "/onboarding/workspace", { name: "Maya Lopez", workspaceName: "Acme" });
  await api.call("POST", "/onboarding/finish");
  workspace = (await api.call<{ workspace: { slug: string } }>("GET", "/workspace")).workspace.slug;
  server = await addFakeServer(stack.controlUrl, api, { name: "Norwood" });
  const answer = server.runner.extraHandlers.get("task.run");
  server.runner.extraHandlers.set("task.run", async (params, write) => {
    const script = String(params.script ?? "");
    if (script.includes("::nz::restarting")) write("::nz::restarting\n");
    else if (script.includes("::nz::boot")) write(`::nz::boot boot-${boot}\n`);
    else if (answer) return answer(params, write);
    return { exitCode: 0, stopped: false, timedOut: false };
  });
  const project = await api.call<{ project: { id: string; slug?: string }; environmentId: string }>(
    "POST",
    "/projects",
    { name: "Storefront" },
  );
  environment = { project: project.project.id, id: project.environmentId };
  await service("Website", "application", [""]);
  await service("Orders", "postgres", [""]);
  container("tunnel", {});
  await server.runner.sendState();
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
});

describe("a service and the server it runs on (spec 62.8, 62.9)", () => {
  test("its Overview names the server, which opens that server's window with all that runs there", async () => {
    const { context, page } = await newPage("light", 1440);
    try {
      const at = servicePath(
        workspace,
        environment.project,
        environment.id,
        services.Website as string,
      );
      await open(page, at);
      const link = page.locator(".nz-server-fact");
      expect((await link.textContent())?.trim()).toBe("Norwood");
      await link.click();
      const dialog = page.locator("#nz-server-details[open]");
      await dialog.waitFor();
      await dialog.getByRole("tab", { name: "Services" }).click();
      await dialog.locator("[data-sd-services]").waitFor({ state: "visible" });
      const rows = dialog.locator("[data-sd-services] li");
      expect(await rows.locator(".nz-sd-service-name").allTextContents()).toEqual([
        "Orders",
        "Website",
      ]);
      expect(await rows.locator(".nz-small").allTextContents()).toEqual([
        "Postgres in Storefront / development",
        "Application in Storefront / development",
      ]);
      // Their status stays current while the window is open.
      const status = dialog.locator(`[data-service-status="${services.Website}"]`);
      expect(await status.textContent()).toBe("Running");
      await set("website", "exited");
      await status.filter({ hasText: "Down" }).waitFor({ timeout: 30_000 });
      await set("website", "running");
      await status.filter({ hasText: "Running" }).waitFor({ timeout: 30_000 });
      await page.screenshot({ path: `${SHOTS}/server-services-light-1440.png` });
      // The address is the page's own again, so a reload doesn't open the window by itself.
      expect(new URL(page.url()).search).toBe("");
      // A service's name leads to it.
      await rows.filter({ hasText: "Orders" }).getByRole("link").click();
      await page.waitForURL(new RegExp(`/services/${services.Orders}$`));
    } finally {
      await context.close();
    }
  }, 120_000);
});

describe("a service that goes down (spec 5.2)", () => {
  test("its card and the list say so with no reload, and that it is back", async () => {
    const { context, page } = await newPage("dusk", 1440);
    try {
      await open(page, projectPath(workspace, environment.project, environment.id));
      await says(page, "Website", "Running", "ok");
      await set("website", "exited");
      await says(page, "Website", "Down", "fail");
      // On its card and in the list under it.
      expect(
        await page.locator(`[data-service-status="${services.Website}"]`).allTextContents(),
      ).toEqual(["Down", "Down"]);
      await says(page, "Orders", "Running", "ok");
      await page.screenshot({ path: `${SHOTS}/project-down-dusk-1440.png` });
      await set("website", "running");
      await says(page, "Website", "Running", "ok");
      expect(await same(page)).toBe(true);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("a page that wants to redraw itself doesn't call back someone who is leaving it", async () => {
    const { context, page } = await newPage("dark", 1440);
    const website = services.Website as string;
    try {
      const at = servicePath(workspace, environment.project, environment.id, website);
      await open(page, at);
      await says(page, "Website", "Running", "ok");
      // The next page is held on its way, and meanwhile this one goes out of date.
      let asked = () => {};
      const leaving = new Promise<void>((resolve) => {
        asked = resolve;
      });
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/dashboard/domains", async (route) => {
        asked();
        await held;
        await route.continue();
      });
      await page.locator('a[href$="/dashboard/domains"]:visible').first().click();
      await leaving;
      await api.call("POST", `/services/${website}/stop`);
      // Long enough for the page to hear of it, and for the redraw it would have started.
      await page.waitForTimeout(3000);
      expect(new URL(page.url()).pathname).toBe(at);
      release();
      await page.waitForURL(/\/dashboard\/domains$/, { timeout: 15_000 });
    } finally {
      await api.call("POST", `/services/${website}/start`);
      await server.runner.sendState();
      await context.close();
    }
  }, 120_000);

  test("a menu opened while the page redraws itself stays open", async () => {
    const { context, page } = await newPage("dark", 1440);
    const website = services.Website as string;
    try {
      const at = servicePath(workspace, environment.project, environment.id, website);
      await open(page, at);
      await says(page, "Website", "Running", "ok");
      // The redraw's page is held on its way, until the menu is open.
      let asked = () => {};
      const redraw = new Promise<void>((resolve) => {
        asked = resolve;
      });
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(`**${at}`, async (route) => {
        asked();
        await held;
        await route.continue();
      });
      const drawn = page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            document.addEventListener("astro:page-load", () => resolve(), { once: true });
          }),
      );
      // Stopped somewhere else: the page draws itself again.
      await api.call("POST", `/services/${website}/stop`);
      await redraw;
      const menu = page.locator("[data-menu]:popover-open");
      await page.locator(".nz-head-menu").first().click();
      await menu.waitFor();
      release();
      await drawn;
      expect(await same(page)).toBe(true);
      expect(await menu.getByRole("menuitem", { name: "Start" }).isVisible()).toBe(true);
      expect(await page.locator(".nz-head-menu").first().getAttribute("aria-expanded")).toBe(
        "true",
      );
      await page.unroute(`**${at}`);
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      await api.call("POST", `/services/${website}/start`);
      await server.runner.sendState();
      await status(page, "Website")
        .filter({ hasText: /^\s*Running/ })
        .waitFor();
      await says(page, "Website", "Running", "ok");
    } finally {
      await context.close();
    }
  }, 120_000);

  test("a dialog opened while the page redraws itself stays, with what is typed in it", async () => {
    const { context, page } = await newPage("light", 1440);
    const website = services.Website as string;
    try {
      const at = servicePath(workspace, environment.project, environment.id, website);
      await open(page, at);
      await says(page, "Website", "Running", "ok");
      let asked = () => {};
      const redraw = new Promise<void>((resolve) => {
        asked = resolve;
      });
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(`**${at}`, async (route) => {
        asked();
        await held;
        await route.continue();
      });
      const drawn = page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            document.addEventListener("astro:page-load", () => resolve(), { once: true });
          }),
      );
      await api.call("POST", `/services/${website}/stop`);
      await redraw;
      const dialog = page.locator("dialog[open]");
      await page.locator('[data-dialog-open="nz-add-domain"]:visible').first().click();
      await dialog.waitFor();
      await dialog.getByText("Use my own domain").click();
      const field = dialog.locator("[data-domain-host]");
      await field.click();
      await page.keyboard.type("shop.exa");
      release();
      await drawn;
      expect(await same(page)).toBe(true);
      expect(await dialog.count()).toBe(1);
      // Typing goes on where it was, and the page behind is still out of reach.
      await page.keyboard.type("mple.com");
      expect(await field.inputValue()).toBe("shop.example.com");
      expect(await page.evaluate(() => document.querySelector("dialog:modal") !== null)).toBe(true);
      await says(page, "Website", "Not running", "idle");
      await page.unroute(`**${at}`);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await api.call("POST", `/services/${website}/start`);
      await server.runner.sendState();
      await status(page, "Website")
        .filter({ hasText: /^\s*Running/ })
        .waitFor();
      await says(page, "Website", "Running", "ok");
    } finally {
      await context.close();
    }
  }, 120_000);

  test("a builder picked and not saved keeps its fields when the page redraws itself", async () => {
    const { context, page } = await newPage("dark", 1440);
    const website = services.Website as string;
    try {
      await open(page, servicePath(workspace, environment.project, environment.id, website));
      await says(page, "Website", "Running", "ok");
      const builder = page.locator("#nz-build-type");
      const path = page.locator("#nz-build-dockerfile");
      await page.locator("details", { has: builder }).last().locator("summary").first().click();
      await builder.selectOption("dockerfile");
      await path.fill("docker/web.Dock");
      const redrawn = page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            document.addEventListener("astro:page-load", () => resolve(), { once: true });
          }),
      );
      await api.call("POST", `/services/${website}/stop`);
      await redrawn;
      await page.keyboard.type("erfile");
      expect(await builder.inputValue()).toBe("dockerfile");
      expect(await path.isVisible()).toBe(true);
      expect(await path.inputValue()).toBe("docker/web.Dockerfile");
      expect(await same(page)).toBe(true);
    } finally {
      await api.call("POST", `/services/${website}/start`);
      await server.runner.sendState();
      await context.close();
    }
  }, 60_000);

  test("saving a port keeps a mount that is still being filled in", async () => {
    const { context, page } = await newPage("light", 1440);
    const website = services.Website as string;
    try {
      await open(
        page,
        `${servicePath(workspace, environment.project, environment.id, website)}/advanced`,
      );
      const ports = page.locator("[data-ports-form]");
      const mounts = page.locator("[data-mounts-form]");
      await mounts.locator('[data-row-add="mount"]:visible').first().click();
      await mounts.locator('[data-row="mount"] [name="name"]').fill("uploads");
      await ports.locator('[data-row-add="port"]:visible').first().click();
      await ports.locator('[data-row="port"] [name="containerPort"]').fill("25565");
      await ports.locator('[data-row="port"] [name="publishedPort"]').fill("25565");
      await ports.locator("[data-rows-save]:visible").click();
      // Saved, and drawn again as the page has it now; the mount is still there to go on with.
      await ports.locator("[data-rows-save]").waitFor({ state: "hidden" });
      await page.waitForFunction(
        () =>
          !document.querySelector("[data-ports-form][data-changed], [data-ports-form][data-busy]"),
      );
      expect(await same(page)).toBe(true);
      expect(await mounts.locator('[data-row="mount"] [name="name"]').inputValue()).toBe("uploads");
      await mounts.locator('[data-row="mount"] [name="containerPath"]').fill("/app/uploads");
      await mounts.locator("[data-rows-save]:visible").click();
      await mounts.locator("[data-rows-save]").waitFor({ state: "hidden" });
      const saved = await api.call<{
        service: { settings: { ports: unknown[]; mounts: unknown[] } };
      }>("GET", `/services/${website}`);
      expect(saved.service.settings.ports).toHaveLength(1);
      expect(saved.service.settings.mounts).toHaveLength(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  test("its own page offers Start only while it is down, and Start brings it back", async () => {
    const { context, page } = await newPage("light", 1440);
    try {
      await open(
        page,
        servicePath(workspace, environment.project, environment.id, services.Website as string),
      );
      await says(page, "Website", "Running", "ok");
      const start = page.locator(`[data-when-down="${services.Website}"]`);
      expect(await start.getAttribute("hidden")).not.toBeNull();
      await set("website", "exited");
      await says(page, "Website", "Down", "fail");
      await page.locator(".nz-head-menu").first().click();
      await start.waitFor({ state: "visible" });
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${SHOTS}/service-down-light-1440.png` });
      await start.click();
      const confirm = page.locator("dialog[open]");
      if (await confirm.count()) await confirm.getByRole("button", { name: "Start" }).click();
      const deadline = Date.now() + 20_000;
      while (box("website")?.state !== "running" && Date.now() < deadline) await Bun.sleep(100);
      expect(box("website")?.state).toBe("running");
      await server.runner.sendState();
      await says(page, "Website", "Running", "ok");
      expect(await start.first().isVisible()).toBe(false);
    } finally {
      await context.close();
    }
  }, 120_000);
});

describe("restarting its server (spec 46.7)", () => {
  test("the dialog names what stops and starts again, in every theme and width", async () => {
    for (const theme of ["light", "dark", "dusk"] as const) {
      for (const width of [375, 1440]) {
        const { context, page } = await newPage(theme, width);
        try {
          await open(page, `/${workspace}/dashboard/servers`);
          await page.evaluate((id) => {
            document.dispatchEvent(
              new CustomEvent("nz:server-details", { detail: { serverId: id }, cancelable: true }),
            );
          }, server.id);
          const details = page.locator("#nz-server-details");
          await details.locator('[data-sd-tab="security"]').click();
          const ask = await restartDialog(page);
          expect((await ask.locator(".nz-dialog-title").textContent())?.trim()).toBe(
            SERVER_RESTART_TEXT.heading("Norwood"),
          );
          expect(await ask.locator("[data-restart-services] dd").textContent()).toBe(
            "Orders and Website",
          );
          expect(await ask.locator("[data-restart-others] dd").textContent()).toBe("tunnel");
          await page.waitForTimeout(300);
          const frame = await ask.boundingBox();
          expect(frame && frame.x >= 0 && frame.x + frame.width <= width).toBe(true);
          expect(await ask.evaluate((item) => item.scrollWidth <= item.clientWidth)).toBe(true);
          await page.screenshot({ path: `${SHOTS}/restart-${theme}-${width}.png` });
        } finally {
          await context.close();
        }
      }
    }
  }, 180_000);

  test("its services say it is restarting, and all that ran is started again", async () => {
    const { context, page } = await newPage("light", 1440);
    try {
      await open(page, projectPath(workspace, environment.project, environment.id));
      await says(page, "Website", "Running", "ok");
      await api.call("POST", `/servers/${server.id}/restart`);
      await says(page, "Website", "Server restarting", "run");
      await page.screenshot({ path: `${SHOTS}/restarting-light-1440.png` });
      for (const item of server.runner.containers.values()) item.state = "exited";
      boot += 1;
      await server.restart(1_500);
      await server.runner.sendState();
      const deadline = Date.now() + 60_000;
      const up = () => ["website", "orders", "tunnel"].every((n) => box(n)?.state === "running");
      while (!up() && Date.now() < deadline) await Bun.sleep(200);
      expect(up()).toBe(true);
      await server.runner.sendState();
      await says(page, "Website", "Running", "ok");
      await says(page, "Orders", "Running", "ok");
      expect(await same(page)).toBe(true);
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  }, 180_000);

  test("a long list ends in a button that shows every name", async () => {
    for (let n = 1; n <= 9; n += 1) container(`helper-${n}`, {});
    await server.runner.sendState();
    const { context, page } = await newPage("dusk", 375);
    try {
      await open(page, `/${workspace}/dashboard/servers`);
      const ask = await restartDialog(page);
      const others = ask.locator("[data-restart-others] dd");
      expect(await others.textContent()).toMatch(/^helper-1, .* and \d+ more$/);
      await page.screenshot({ path: `${SHOTS}/restart-long-dusk-375.png` });
      await others.getByRole("button", { name: /^\d+ more$/ }).click();
      const names = [...Array(9).keys()].map((n) => `helper-${n + 1}`);
      expect(await others.textContent()).toBe(`${names.join(", ")} and tunnel`);
      // The keyboard stays there, and the dialog still fits.
      expect(await others.evaluate((item) => item === document.activeElement)).toBe(true);
      expect(await ask.evaluate((item) => item.scrollWidth <= item.clientWidth)).toBe(true);
      await page.screenshot({ path: `${SHOTS}/restart-long-open-dusk-375.png` });
    } finally {
      for (let n = 1; n <= 9; n += 1) {
        server.runner.containers.delete(`c-helper-${n}`.padEnd(64, "0"));
      }
      await server.runner.sendState();
      await context.close();
    }
  }, 120_000);
});

describe("a Compose service that goes down (spec 5.2)", () => {
  test("its own page and its Containers table say so with no reload", async () => {
    await service("Reports", "compose", ["-front", "-worker"], {
      composeFile:
        "services:\n  front:\n    image: example/app:1\n  worker:\n    image: example/app:1\n",
    });
    await server.runner.sendState();
    for (const [theme, width] of [
      ["light", 1440],
      ["dark", 375],
    ] as const) {
      const { context, page } = await newPage(theme, width);
      try {
        await open(
          page,
          servicePath(workspace, environment.project, environment.id, services.Reports as string),
        );
        await says(page, "Reports", "Running", "ok");
        await page.screenshot({ path: `${SHOTS}/compose-up-${theme}-${width}.png` });
        await set("reports-worker", "exited");
        await says(page, "Reports", "Down", "fail");
        await page
          .locator("[data-compose-containers]")
          .getByText(/exited|stopped/i)
          .first()
          .waitFor();
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${SHOTS}/compose-down-${theme}-${width}.png` });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await set("reports-worker", "running");
        await says(page, "Reports", "Running", "ok");
        expect(await same(page)).toBe(true);
      } finally {
        await context.close();
      }
    }
    expect(problems).toEqual([]);
  }, 180_000);
});

describe("a database and who can reach it (spec 65.2)", () => {
  test("the Security tab lists an open one, Make private closes it, and it connects through SSH", async () => {
    await service("Ledger", "postgres", [""]);
    const db = new SQL(stack.env.DATABASE_URL as string);
    await db`update service set public_port = 20001 where id = ${services.Ledger}`;
    await db.close();
    await server.runner.sendState();
    const { context, page } = await newPage("light", 1440);
    try {
      await open(page, `/${workspace}/dashboard/servers?server=${server.id}`);
      const dialog = page.locator("#nz-server-details[open]");
      await dialog.waitFor();
      await dialog.getByRole("tab", { name: "Security" }).click();
      const group = dialog.locator("[data-sd-open-group]");
      await group.waitFor({ state: "visible" });
      expect(await group.locator(".nz-sd-service-name").allTextContents()).toEqual(["Ledger"]);
      expect(await group.locator(".nz-small").allTextContents()).toEqual([
        "Port 20001, Postgres in Storefront / development",
      ]);
      for (const theme of ["light", "dark", "dusk"] as const) {
        await page.evaluate((name) => {
          document.documentElement.dataset.theme = name;
          document.documentElement.dataset.tone = name === "light" ? "light" : "dark";
        }, theme);
        await page.screenshot({ path: `${SHOTS}/open-databases-${theme}-1440.png` });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: `${SHOTS}/open-databases-dusk-390.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
      await group.getByRole("button", { name: "Actions for Ledger" }).click();
      await group.getByRole("menuitem", { name: "Make private" }).click();
      const ask = page.locator("#nz-confirm-action");
      await ask.waitFor({ state: "visible" });
      expect(await ask.textContent()).toContain(
        "Make Ledger private? Its public port closes and it restarts in the background.",
      );
      await ask.getByRole("button", { name: "Make private" }).click();
      // The window stays where it is, and the heading goes with the last open one.
      await group.waitFor({ state: "hidden" });
      expect(await dialog.isVisible()).toBe(true);
      expect(await same(page)).toBe(true);
    } finally {
      await context.close();
    }

    // Its deploy gave it a port on the server's own address.
    const view = async () =>
      (
        await api.call<{ connection: { laptop: { port: number; command: string } | null } }>(
          "GET",
          `/services/${services.Ledger}/connection`,
        )
      ).connection.laptop;
    for (let i = 0; i < 300 && !(await view()); i++) await Bun.sleep(100);
    const laptop = await view();
    expect(laptop?.command).toMatch(/^ssh -N -L \d+:127\.0\.0\.1:\d+ \S+@\S+$/);
    const at = servicePath(
      workspace,
      environment.project,
      environment.id,
      services.Ledger as string,
    );
    for (const [theme, width] of [
      ["light", 1440],
      ["dark", 390],
      ["dusk", 1440],
      ["light", 390],
    ] as const) {
      const shown = await newPage(theme, width);
      try {
        await open(shown.page, at);
        const card = shown.page.locator("[data-connection]");
        const steps = card.locator("[data-conn-steps]");
        // Closed until it is asked for.
        expect(await steps.getAttribute("open")).toBeNull();
        expect(await card.locator("[data-conn-command]").isVisible()).toBe(false);
        await card.scrollIntoViewIfNeeded();
        await shown.page.screenshot({ path: `${SHOTS}/laptop-closed-${theme}-${width}.png` });
        await steps.getByText("Show the steps").click();
        expect(await card.locator("[data-conn-command]").textContent()).toBe(laptop?.command ?? "");
        const url = card.locator('[data-conn-url="laptop"]');
        expect(await url.textContent()).toBe(
          `postgresql://postgres:••••••••@localhost:${laptop?.port}/postgres`,
        );
        await steps.getByRole("button", { name: "Show password" }).click();
        await url.filter({ hasNotText: "•" }).waitFor();
        expect(await url.textContent()).toMatch(
          new RegExp(`^postgresql://postgres:[A-Za-z0-9]{24}@localhost:${laptop?.port}/postgres$`),
        );
        await steps.getByRole("button", { name: "Hide password" }).click();
        await url.filter({ hasText: "•" }).waitFor();
        await card.screenshot({ path: `${SHOTS}/laptop-open-${theme}-${width}.png` });
        // Nothing runs out of the page.
        expect(
          await shown.page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
      } finally {
        await shown.context.close();
      }
    }
  }, 180_000);

  test("variables being typed when its page redraws itself stay as they are, and save", async () => {
    const { context, page } = await newPage("dusk", 1440);
    const reports = services.Reports as string;
    const drawn = () =>
      page.evaluate(
        () =>
          new Promise<string>((resolve) => {
            document.addEventListener("astro:page-load", () => resolve("drawn"), { once: true });
            window.setTimeout(() => resolve("not drawn again"), 25_000);
          }),
      );
    try {
      await open(page, servicePath(workspace, environment.project, environment.id, reports));
      await says(page, "Reports", "Running", "ok");
      const own = page.locator("[data-vars]").first();
      await own.locator("[data-vars-edit]:visible").first().click();
      await own.locator("[data-row-name]").first().waitFor();
      await page.keyboard.type("API_URL");
      await page.keyboard.press("Tab");
      await page.keyboard.type("https://api.exa");
      // Stopped somewhere else: the page draws itself again, under the person typing.
      let redrawn = drawn();
      await api.call("POST", `/services/${reports}/stop`);
      expect(await redrawn).toBe("drawn");
      expect(await same(page)).toBe(true);
      await page.keyboard.type("mple.com");
      expect(await own.locator("[data-row-name]").inputValue()).toBe("API_URL");
      expect(await own.locator("[data-row-value]").inputValue()).toBe("https://api.example.com");
      // The same in the text box, with the cursor in the middle of the text.
      await own.getByRole("button", { name: "Edit as .env" }).click();
      const text = own.locator("[data-vars-text]");
      await text.fill("API_URL=https://api.example.com\nRETRIES=\nLOG_LEVEL=info\n");
      await text.evaluate((area: HTMLTextAreaElement) => {
        const at = area.value.indexOf("RETRIES=") + "RETRIES=".length;
        area.focus();
        area.setSelectionRange(at, at);
      });
      redrawn = drawn();
      await api.call("POST", `/services/${reports}/start`);
      await server.runner.sendState();
      expect(await redrawn).toBe("drawn");
      await page.keyboard.type("3");
      const typed = "API_URL=https://api.example.com\nRETRIES=3\nLOG_LEVEL=info\n";
      expect(await text.inputValue()).toBe(typed);
      await own.getByRole("button", { name: "Save variables" }).click();
      await page.locator('[data-var-name="RETRIES"]').waitFor();
      expect(await own.locator("[data-vars-editor]").isHidden()).toBe(true);
      const saved = await api.call<{ text: string }>(
        "POST",
        `/services/${reports}/variables/reveal`,
      );
      expect(saved.text).toBe(typed);
      // An edit in the Compose file goes on while a variable for it is saved, and saves after it.
      const file = page.locator("#nz-compose-raw");
      const before = await file.inputValue();
      await file.fill(`${before}# reads RETRIES\n`);
      await own.locator("[data-vars-edit]:visible").first().click();
      await own.locator('[data-row-value="1"]').fill("5");
      redrawn = drawn();
      await own.getByRole("button", { name: "Save variables" }).click();
      expect(await redrawn).toBe("drawn");
      expect(await file.inputValue()).toBe(`${before}# reads RETRIES\n`);
      const form = page.locator("form", { has: file });
      redrawn = drawn();
      await form.getByRole("button", { name: "Save" }).click();
      expect(await redrawn).toBe("drawn");
      const service = await api.call<{
        service: { settings: { source: { composeFile: string } } };
      }>("GET", `/services/${reports}`);
      expect(service.service.settings.source.composeFile).toContain("# reads RETRIES");
      expect(await file.inputValue()).toContain("# reads RETRIES");
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  }, 90_000);
});
