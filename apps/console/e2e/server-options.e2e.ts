import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $ } from "bun";
import { type Browser, chromium, type Page } from "playwright";
import { installFakeCompose } from "../../control/test/support/fake-compose.ts";
import { servicePath } from "../src/lib/routes.ts";
import { addFakeServer, type FakeServer } from "../test-support/fake-runner-link.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * Options that reach the server (spec 65.3) in the browser: a member reads on Preview and on
 * Deploy who has to deploy the Docker socket first, the owner deploys it, and after that the
 * member can. Saving a server folder on an app says the same.
 *
 *   bun test e2e/server-options.e2e.ts      (builds the console and runs the build)
 *   E2E_SKIP_BUILD=1 bun test …             (runs the build already in dist/)
 *
 * Needs the development PostgreSQL; uses ports 4192 and 4492 and a database named nz_so_….
 * Screenshots go to test-artifacts/server-options/.
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "server-options");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const MEMBER = { email: "sam@example.com", password: "member-password-1" };
const FILE = `services:
  panel:
    image: portainer/portainer-ce:2.21
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /srv/panel:/data
`;
const ASK =
  "Ask an owner or administrator of this workspace to deploy it once. After that you can deploy it yourself.";

let stack: Stack;
let server: FakeServer;
let browser: Browser;
let owner: ApiSession;
let member: ApiSession;
let paths = { compose: "", app: "" };
const problems: string[] = [];

async function open(
  session: ApiSession,
  path: string,
  look: { theme?: string; width?: number } = {},
): Promise<Page> {
  const width = look.width ?? 1440;
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addCookies([
    { name: "nz_session", value: session.sessionToken(), url: stack.consoleUrl },
    { name: "nz_theme", value: look.theme ?? "dusk", url: stack.consoleUrl },
  ]);
  const page = await context.newPage();
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(`${stack.consoleUrl}${path}`, { waitUntil: "load" });
  return page;
}

async function openPreview(page: Page): Promise<string> {
  await page.locator("[data-compose-preview]").click();
  await page
    .locator("#nz-compose-preview[open] [data-compose-preview-files]:not([hidden])")
    .waitFor({ timeout: 15_000 });
  return ((await page.locator("[data-compose-preview-alerts]").textContent()) ?? "").replace(
    /\s+/g,
    " ",
  );
}

async function deploy(page: Page): Promise<string> {
  await page.locator('[data-service-action="deploy"]').first().click();
  await page.locator("[data-confirm-action-go]").click();
  const said = page
    .locator(".nz-toast, [data-confirm-action-error]:not([hidden])", {
      hasText: /Deployment complete|Ask an owner/,
    })
    .last();
  await said.waitFor({ timeout: 30_000 });
  return ((await said.textContent()) ?? "").trim();
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_SKIP_BUILD !== "1") await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  stack = await startStack({
    console: "built",
    label: "server-options",
    controlPort: 4192,
    consolePort: 4492,
    databasePrefix: "nz_so",
    env: { NEARZERO_DNS_RESOLVERS: "127.0.0.1:9", NEARZERO_PLATFORM_DOMAIN: "apps.example.test" },
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  owner = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  const named = await owner.call<{ workspace: { slug: string } }>("POST", "/onboarding/workspace", {
    name: "Maya Lopez",
    workspaceName: "Acme",
  });
  await owner.call("POST", "/onboarding/finish");
  server = await addFakeServer(stack.controlUrl, owner);
  installFakeCompose(server.runner);
  const { project, environmentId } = await owner.call<{
    project: { id: string };
    environmentId: string;
  }>("POST", "/projects", { name: "Shop" });
  const create = async (kind: "compose" | "application", settings: object) => {
    const made = await owner.call<{ service: { id: string } }>(
      "POST",
      `/environments/${environmentId}/services`,
      { kind, name: kind === "compose" ? "panel" : "web", serverId: server.id, settings },
    );
    await owner.call("PATCH", `/services/${made.service.id}/deploy-settings`, {
      stabilitySeconds: 0,
    });
    return made.service.id;
  };
  const compose = await create("compose", { format: "compose", composeFile: FILE });
  const app = await create("application", { image: "nginx:1.27", servicePort: 80 });
  const { slug } = named.workspace;
  paths = {
    compose: servicePath(slug, project.id, environmentId, compose),
    app: servicePath(slug, project.id, environmentId, app, "advanced"),
  };
  const added = await owner.call<{ member: { person: { id: string } } }>(
    "POST",
    "/workspace/members",
    {
      email: MEMBER.email,
      role: "member",
      policyIds: [],
      password: MEMBER.password,
    },
  );
  await owner.call("PUT", `/workspace/members/${added.member.person.id}/access`, {
    policyIds: [],
    capabilities: ["services.create"],
    scope: {
      allProjects: true,
      projectIds: [],
      environmentIds: [],
      serviceIds: [],
      allServers: true,
      serverIds: [],
      allGitAccounts: false,
      gitAccountIds: [],
    },
  });
  member = await ApiSession.signIn(stack.consoleUrl, MEMBER.email, MEMBER.password);
  await member.call("POST", "/onboarding/name", { name: "Sam Rivera" });
  browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await stack?.stop();
}, 120_000);

describe("options that reach the server", () => {
  test("a member is told who deploys them first, then can deploy them", async () => {
    for (const [theme, width] of [
      ["dusk", 1440],
      ["light", 1440],
      ["dark", 390],
    ] as const) {
      const page = await open(member, paths.compose, { theme, width });
      const alerts = await openPreview(page);
      expect(alerts).toContain(ASK);
      expect(alerts).toContain("Options an administrator has to approve");
      await page.screenshot({ path: resolve(SHOTS, `preview-member-${theme}-${width}.png`) });
      await page.context().close();
    }
    const sam = await open(member, paths.compose);
    expect(await deploy(sam)).toContain(ASK);
    await sam.screenshot({ path: resolve(SHOTS, "deploy-member.png") });

    const maya = await open(owner, paths.compose);
    const allowed = await openPreview(maya);
    expect(allowed).not.toContain("Ask an owner");
    await maya.screenshot({ path: resolve(SHOTS, "preview-owner.png") });
    await maya.locator("#nz-compose-preview [data-dialog-close]").last().click();
    expect(await deploy(maya)).toContain("Deployment complete");

    await sam.reload({ waitUntil: "load" });
    expect(await deploy(sam)).toContain("Deployment complete");
    expect(problems).toEqual([]);
  }, 240_000);

  test("saving a server folder on an app says who has to deploy it", async () => {
    for (const [theme, width] of [
      ["dusk", 1440],
      ["light", 390],
    ] as const) {
      const page = await open(member, paths.app, { theme, width });
      const form = page.locator("[data-mounts-form]");
      await form.locator('[data-row-add="mount"]:visible').first().click();
      const row = form.locator('[data-row="mount"]').last();
      await row.locator("[data-mount-kind]").selectOption("bind");
      await row.locator('[name="hostPath"]').fill(`/srv/files-${width}`);
      await row.locator('[name="containerPath"]').fill(`/data-${width}`);
      await form.locator("[data-rows-save]").click();
      await page.getByText(ASK).first().waitFor({ timeout: 15_000 });
      await page.screenshot({
        path: resolve(SHOTS, `advanced-${theme}-${width}.png`),
        fullPage: true,
      });
      await page.context().close();
    }
    expect(problems).toEqual([]);
  }, 120_000);
});
