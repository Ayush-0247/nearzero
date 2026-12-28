import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $ } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { addBackupDatabase } from "../test-support/backup-database.ts";
import { type FakeRunner, fakeHostKey } from "../test-support/fake-runner.ts";
import { rowAction } from "../test-support/menus.ts";
import { ApiSession, type Stack, startStack } from "../test-support/stack.ts";

/**
 * More kinds of storage, and backups without a schedule, through the console (spec 59): a
 * database's Backups tab adds its first destination right there (an SFTP server, whose own key is
 * shown and agreed to before anything is sent), backs up once, and schedules to several
 * destinations at once; Settings → Backups asks each provider only for what it needs. The server
 * is the pretend runner of test-support/fake-runner.ts.
 *
 *   bun test e2e/backup-storage.e2e.ts      (builds the console and runs the production build)
 *
 * Needs the development PostgreSQL; uses ports 4182 and 4482 and a database named nz_bs_….
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "backup-storage");
const OWNER = { email: "owner@example.com", password: "owner-password-1" };
const SECRETS = ["sftp-password-9", "azure-key", "google-secret-key"];
const AZURE_KEY = Buffer.alloc(64, 5).toString("base64");

let stack: Stack;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let runner: FakeRunner;
let api: ApiSession;
let backupsPath = "";
const problems: string[] = [];
/** Bodies of what the page sent to add, test or read a destination. */
const sent: { path: string; body: Record<string, unknown> }[] = [];

function watch(target: Page): void {
  target.on("request", (request) => {
    const url = new URL(request.url());
    if (SECRETS.some((secret) => url.href.includes(secret))) problems.push("a secret in a URL");
    if (request.method() !== "GET" && url.pathname.includes("/backup-destinations")) {
      sent.push({
        path: `${request.method()} ${url.pathname.replace("/api/v1", "")}`,
        body: request.postDataJSON() as Record<string, unknown>,
      });
    }
  });
  target.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() === "error" && !/status of (4\d\d)/.test(message.text()))
      problems.push(`console error: ${message.text()}`);
  });
}

const toast = async (text: string | RegExp): Promise<void> => {
  await page.locator(".nz-toast", { hasText: text }).last().waitFor({ timeout: 20_000 });
};
const dialog = () => page.locator("#nz-destination");
const shot = (name: string) => page.screenshot({ path: resolve(SHOTS, `${name}.png`) });
/** The labels of the fields in sight, in their order. */
const asked = () =>
  dialog().evaluate((node) =>
    [...node.querySelectorAll<HTMLElement>(".nz-label, .nz-segmented")]
      .filter((label) => label.getClientRects().length > 0)
      .map((label) => label.textContent?.trim().replace(/\s+/g, " ") ?? ""),
  );
const where = (provider: string) =>
  dialog().locator("#nz-destination-provider").selectOption(provider);
const add = () => dialog().getByRole("button", { name: "Add destination", exact: true }).click();

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  if (process.env.E2E_CONSOLE !== "dev" && process.env.E2E_SKIP_BUILD !== "1") {
    await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  }
  stack = await startStack({
    console: process.env.E2E_CONSOLE === "dev" ? "dev" : "built",
    label: "backup-storage",
    controlPort: 4182,
    consolePort: 4482,
    databasePrefix: "nz_bs",
  });
  await stack.createOwner(OWNER.email, OWNER.password);
  api = await ApiSession.signIn(stack.consoleUrl, OWNER.email, OWNER.password);
  ({ runner, backupsPath } = await addBackupDatabase(stack, api));
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([
    { name: "nz_session", value: api.sessionToken(), url: stack.consoleUrl },
  ]);
  page = await context.newPage();
  watch(page);
}, 600_000);

afterAll(async () => {
  runner?.stop();
  await browser?.close();
  await stack?.stop();
});

describe("storage and one-time backups through the console (spec 59)", () => {
  test("the first destination is added on the Backups tab, after its server's key is agreed to", async () => {
    await page.goto(`${stack.consoleUrl}${backupsPath}`);
    const notice = page.locator("[data-backups-notice]");
    expect(await notice.textContent()).toContain("Choose where backups go");
    // Nothing that can't be pressed yet.
    expect(await page.locator("[data-backup-now-open], [data-schedule-open]").count()).toBe(0);
    await notice.getByRole("button", { name: "Add destination" }).click();
    await where("sftp");
    expect(await asked()).toEqual([
      "Where backups go",
      "Name",
      "Server address",
      "Port",
      "User name",
      "Folder",
      "PasswordPrivate key",
      "Password",
    ]);
    // What is missing is said under each field, and nothing is sent.
    await add();
    expect(await dialog().locator("[data-field-error]:visible").allTextContents()).toEqual([
      "Enter the server's address, like backup.example.com.",
      "Enter the user name backups sign in with.",
      "Enter the folder backups go to, like backups.",
      "Enter the user's password.",
    ]);
    expect(sent).toEqual([]);

    await dialog().locator("#nz-destination-host").fill("backup.example.com");
    await dialog().locator("#nz-destination-user").fill("u123456");
    await dialog().locator("#nz-destination-folder").fill("backups");
    await dialog().locator("#nz-destination-password").fill("sftp-password-9");
    await add();
    const step = dialog().locator("[data-destination-key-step]");
    await step.waitFor();
    expect(await step.textContent()).toContain("backup.example.com:22 shows this key");
    const fingerprint = await step.locator("[data-destination-key-shown]").textContent();
    expect(fingerprint).toMatch(/^ED25519 SHA256:[A-Za-z0-9+/]{43}$/);
    expect(await dialog().locator("[data-destination-fields]").isVisible()).toBe(false);
    // Only the address went out.
    expect(sent).toEqual([
      {
        path: "POST /backup-destinations/host-key",
        body: { host: "backup.example.com", port: "22" },
      },
    ]);
    await shot("sftp-key");
    // "Back" keeps what was typed, and doesn't take the key.
    await step.getByRole("button", { name: "Back" }).click();
    expect(await dialog().locator("#nz-destination-password").inputValue()).toBe("sftp-password-9");
    expect(await dialog().locator("[data-destination-known]").isVisible()).toBe(false);
    await add();
    await step.getByRole("button", { name: "Yes, it's my server" }).click();
    await toast("Destination added");
    expect(sent.at(-1)).toEqual({
      path: "POST /backup-destinations",
      body: {
        name: "SFTP server",
        provider: "sftp",
        host: "backup.example.com",
        port: "22",
        user: "u123456",
        folder: "backups",
        password: "sftp-password-9",
        privateKey: "",
        hostKey: runner.hostKey,
      },
    });
    // Still on the Backups tab, with the next step.
    expect(new URL(page.url()).pathname).toBe(backupsPath);
    await page.locator(".nz-panel-empty-title", { hasText: "No backups yet" }).waitFor();
    expect(await page.content()).not.toContain("sftp-password-9");
  }, 120_000);

  test("Back up now needs no schedule, and its row follows the backup to the end", async () => {
    await shot("no-backups");
    await page.getByRole("button", { name: "Back up now", exact: true }).click();
    const now = page.locator("#nz-backup-now");
    expect(await now.locator("select[name=destinationId] option").allTextContents()).toEqual([
      "SFTP server (backups)",
    ]);
    expect(await now.locator("[name=database]").inputValue()).toBe("postgres");
    await now.getByRole("button", { name: "Back up now", exact: true }).click();
    await toast("Backup started. It shows under Backups.");
    const row = page.locator("[data-backup-row]").first();
    await row.waitFor();
    await page.evaluate(() => {
      (window as unknown as { nzMarker: number }).nzMarker = 42;
    });
    // Restore comes once the backup is there; its pill only ever says something is not right.
    await row.getByRole("button", { name: /^Restore the backup of/ }).waitFor({ timeout: 30_000 });
    expect(await row.locator("[data-backup-state]").isVisible()).toBe(false);
    expect(await row.locator("[data-backup-size]").textContent()).toBe("2.0 KB");
    expect(await page.evaluate(() => (window as unknown as { nzMarker?: number }).nzMarker)).toBe(
      42,
    );
    const [key] = [...runner.bucket.keys()];
    expect(key).toMatch(/\/manual\/.+\.sql\.gz$/);
    expect(runner.lastParams.get("backup.database")?.destination).toMatchObject({
      provider: "sftp",
      hostKey: runner.hostKey,
    });
    await shot("one-time");
    // Restore opens on that very backup, ready to go: nothing to look for (66.9).
    await row.getByRole("button", { name: /^Restore the backup of/ }).click();
    const restore = page.locator("#nz-restore");
    await restore.locator("[data-restore-chosen]").waitFor();
    expect(await restore.locator("[data-restore-title]").textContent()).toContain("2.0 KB");
    expect(await restore.locator("[data-restore-chosen]").textContent()).toBe(key ?? "");
    expect(await restore.getByLabel("Into a new database").isChecked()).toBe(true);
    // Another one can still be picked, from the same folder.
    await restore.getByRole("button", { name: "Choose another" }).click();
    const file = restore.locator('input[name="restoreKey"]');
    await file.first().waitFor();
    expect(
      await file.evaluateAll((all) =>
        all.map((item) => [(item as HTMLInputElement).value, (item as HTMLInputElement).checked]),
      ),
    ).toEqual([[key ?? "", true]]);
    expect(await restore.locator("#nz-restore-folder").inputValue()).toBe("manual");
    await page.keyboard.press("Escape");
    // Looking for older ones starts in the same folder, while there is no schedule.
    await page.getByRole("button", { name: "Find older backups" }).click();
    expect(await restore.locator("#nz-restore-folder").inputValue()).toBe("manual");
    expect(await file.count()).toBe(0);
    await page.keyboard.press("Escape");
  }, 120_000);

  test("each provider is asked only for what it needs", async () => {
    await page.goto(`${stack.consoleUrl}/acme/dashboard/settings/backups`);
    const row = page.locator("[data-destination-row]");
    expect(await row.first().textContent()).toMatch(
      /SFTP server\s*SFTP server\s*backups\s*u123456@backup\.example\.com/,
    );
    await page.getByRole("button", { name: "Add destination", exact: true }).click();
    // Amazon first: its address follows from the region.
    expect(await asked()).toEqual([
      "Where backups go",
      "Name",
      "Bucket",
      "Region",
      "Access key ID",
      "Secret access key",
    ]);
    const name = dialog().locator("#nz-destination-name");
    expect(await name.inputValue()).toBe("Amazon S3");
    await dialog().locator("#nz-destination-bucket").fill("acme-backups");
    await dialog().locator("#nz-destination-access").fill("KEY");
    await dialog().locator("#nz-destination-secret").fill("aws-secret-key");
    await add();
    expect(await dialog().locator("[data-field-error]:visible").allTextContents()).toEqual([
      "Enter the bucket's region, like us-east-1.",
    ]);
    // The name follows the place until somebody types one.
    await where("azure-blob");
    expect(await name.inputValue()).toBe("Azure Blob Storage");
    expect(await asked()).toEqual([
      "Where backups go",
      "Name",
      "Storage account",
      "Container",
      "Account key",
    ]);
    await name.fill("Second copy");
    await where("google-cloud");
    expect(await name.inputValue()).toBe("Second copy");
    expect(await asked()).toEqual([
      "Where backups go",
      "Name",
      "Bucket",
      "Access key ID",
      "Secret access key",
    ]);
    await where("cloudflare-r2");
    expect((await asked()).slice(2, 4)).toEqual(["Endpoint (URL)", "Bucket"]);
    await shot("cloudflare");
    // Cloudflare shows its address with the bucket on the end: it fills both fields.
    await dialog().locator("#nz-destination-bucket").fill("");
    const endpoint = dialog().locator('[name="endpoint"]');
    await endpoint.fill("https://0123456789abcdef.r2.cloudflarestorage.com/acme-backups");
    await endpoint.press("Tab");
    expect(await endpoint.inputValue()).toBe("https://0123456789abcdef.r2.cloudflarestorage.com");
    expect(await dialog().locator("#nz-destination-bucket").inputValue()).toBe("acme-backups");
    await where("azure-blob");
    await dialog().locator("#nz-destination-account").fill("acmebackups");
    await dialog().locator("#nz-destination-container").fill("nightly");
    await dialog().locator("#nz-destination-account-key").fill(AZURE_KEY);
    // A refused test says why, and nothing is saved.
    runner.testRefusal = "AuthenticationFailed";
    sent.length = 0;
    await dialog().getByRole("button", { name: "Test connection" }).click();
    const line = dialog().locator('[data-destination-check][data-ok="false"]');
    await line.waitFor({ timeout: 20_000 });
    expect(await line.textContent()).toContain("Could not reach the container.");
    runner.testRefusal = null;
    await dialog().getByRole("button", { name: "Test connection" }).click();
    await dialog().locator('[data-destination-check][data-ok="true"]').waitFor({ timeout: 20_000 });
    expect(sent.at(-1)?.body).toEqual({
      provider: "azure-blob",
      account: "acmebackups",
      container: "nightly",
      accountKey: AZURE_KEY,
    });
    expect(await row.count()).toBe(1);
    await add();
    await toast("Destination added");
    await row.nth(1).waitFor();
    expect(await page.content()).not.toContain(AZURE_KEY);
    await shot("settings");
  }, 120_000);

  test("editing keeps the kind and the saved password, until the server's key changes", async () => {
    const row = page.locator("[data-destination-row]", { hasText: "SFTP server" });
    sent.length = 0;
    await rowAction(row, "Edit");
    expect(await dialog().locator("#nz-destination-provider").isDisabled()).toBe(true);
    expect(await dialog().locator("[data-destination-known-key]").textContent()).toMatch(
      /^ED25519 SHA256:/,
    );
    const password = dialog().locator("#nz-destination-password");
    expect(await password.getAttribute("placeholder")).toBe("Saved, leave blank to keep");
    await dialog().locator("#nz-destination-folder").fill("/srv/backups");
    await dialog().getByRole("button", { name: "Save destination" }).click();
    await toast("Destination saved");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({ folder: "/srv/backups", password: "", hostKey: "" });
    // The server was set up again: its new key is shown as a change, and the saved password
    // doesn't go to it unasked.
    runner.hostKey = fakeHostKey(9);
    await rowAction(row, "Edit");
    await dialog().getByRole("button", { name: "Check again" }).click();
    const step = dialog().locator("[data-destination-key-step]");
    await step.waitFor();
    expect(await step.locator("[data-destination-key-changed]").isVisible()).toBe(true);
    await step.getByRole("button", { name: "Yes, it's my server" }).click();
    await dialog().getByRole("button", { name: "Save destination" }).click();
    const refusal = dialog().locator("[data-field-error]:visible");
    await refusal.waitFor();
    expect(await refusal.textContent()).toContain("Type the password again.");
    await password.fill("sftp-password-9");
    await dialog().getByRole("button", { name: "Save destination" }).click();
    await page.waitForFunction(
      () => !document.querySelector("#nz-destination")?.hasAttribute("open"),
    );
    // An address nobody checked shows its own key first.
    await rowAction(row, "Edit");
    await dialog().locator("#nz-destination-port").fill("23");
    expect(await dialog().locator("[data-destination-known]").isVisible()).toBe(false);
    await dialog().getByRole("button", { name: "Test connection" }).click();
    await step.waitFor();
    expect(await step.locator("[data-destination-key-changed]").isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    // The next destination starts empty, on the fields.
    await page.getByRole("button", { name: "Add destination", exact: true }).click();
    expect(await dialog().locator("#nz-destination-provider").isDisabled()).toBe(false);
    await where("sftp");
    expect(await dialog().locator("#nz-destination-host").inputValue()).toBe("");
    expect(await password.inputValue()).toBe("");
    await page.keyboard.press("Escape");
  }, 120_000);

  test("one schedule form adds a schedule for every destination ticked", async () => {
    await page.goto(`${stack.consoleUrl}${backupsPath}`);
    await page.getByRole("button", { name: "Add schedule", exact: true }).click();
    const form = page.locator("#nz-schedule");
    const boxes = form.locator("input[name=destinationIds]");
    expect(await boxes.count()).toBe(2);
    expect(await form.locator("#nz-schedule-destination").isVisible()).toBe(false);
    await boxes.nth(0).uncheck();
    await form.getByRole("button", { name: "Add schedule", exact: true }).click();
    await form
      .locator("[data-field-error]:visible", { hasText: "Pick at least one destination." })
      .waitFor();
    await boxes.nth(1).check();
    expect(await form.locator("[data-field-error]:visible").count()).toBe(0);
    await boxes.nth(0).check();
    await shot("several");
    await form.getByRole("button", { name: "Add schedule", exact: true }).click();
    await toast("2 backup schedules added");
    const rows = page.locator("[data-schedule-row]");
    await rows.nth(1).waitFor();
    expect(
      (await rows.locator('td[data-label="Destination"]').allTextContents())
        .map((text) => text.trim())
        .sort(),
    ).toEqual(["SFTP server", "Second copy"]);
    // A saved schedule has one destination of its own.
    await rowAction(rows.first(), "Edit");
    expect(await form.locator("#nz-schedule-destination").isVisible()).toBe(true);
    expect(await boxes.nth(0).isVisible()).toBe(false);
    await form.getByRole("button", { name: "Save schedule" }).click();
    await toast("Backup schedule saved");
    await shot("schedules");
    expect(problems).toEqual([]);
  }, 120_000);
});
