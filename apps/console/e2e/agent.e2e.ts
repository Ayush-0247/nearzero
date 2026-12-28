import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { $, SQL } from "bun";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { generateKeyPair } from "../../control/src/ssh-keys/format.ts";
import { phoneProblems } from "../sweep/phone.ts";
import { type AgentStack, startAgentStack } from "../test-support/agent-stack.ts";
import { addFakeServer } from "../test-support/fake-runner-link.ts";
import { type FakeGitea, startFakeGitea } from "../test-support/git-seed.ts";
import { serviceOnHost } from "../test-support/servers.ts";
import { ApiSession } from "../test-support/stack.ts";

/**
 * The Agent chat end to end (spec 19.3–19.9) against a real control plane and the scripted
 * model server (test-support/fake-model.ts; no real provider is called):
 * - a turn with three steps shows three rows in order with their targets, and the same after a
 *   reload;
 * - Stop mid-turn, and Retry on a failed turn;
 * - closing the page mid-turn and opening the session again replays, then follows live;
 * - the variables form saves straight to the service, and no stored message, model request or
 *   audit record holds the values;
 * - the permission card's "Allow and continue";
 * - a Git import with no provider: Connect links that come back to the chat's own address, and
 *   connecting in a small window of its own, after which the chat goes on by itself (62.2);
 * - attachments (a text file, a refused env file);
 * - renaming, moving (menu and drag) and deleting sessions;
 * - the phone slide-over, with the chat behind it out of reach of pointer, keys and screen
 *   readers until it closes (spec 32.23c);
 * - a running turn's last step: scrolled up to while text streams in fast, it shows clear of
 *   the chat bar and the message box and stays there, at every width the sweep checks (spec
 *   32.23c).
 *
 *   bun test e2e/agent.e2e.ts             (builds the console and runs the production build)
 *   E2E_CONSOLE=dev bun test e2e/...      (uses the dev server instead)
 *
 * Needs the development PostgreSQL; uses ports 4250 and 4550 and a database named nz_m11b_….
 */

const CONSOLE_ROOT = resolve(import.meta.dir, "..");
const SHOTS = resolve(CONSOLE_ROOT, "test-artifacts", "m11b");
const ADMIN_URL =
  process.env.NEARZERO_TEST_DATABASE_URL ??
  "postgres://nearzero:nearzero-dev@127.0.0.1:55440/nearzero";

let agent: AgentStack;
let gitea: FakeGitea;
let browser: Browser;
let page: Page;
let base = "";
let agentPath = "";
const problems: string[] = [];
const serverFailures: string[] = [];

function watch(target: Page): void {
  target.on("pageerror", (error) => problems.push(`script error: ${error.message}`));
  target.on("console", (message) => {
    if (message.type() !== "error") return;
    // 4xx are expected refusals. A 5xx is the server failing (the shared development database
    // times out under load); it is counted and printed, while the page's own errors fail.
    if (/Failed to load resource: .*status of 5\d\d/.test(message.text())) {
      serverFailures.push(message.text());
      return;
    }
    if (!/status of 4\d\d/.test(message.text())) problems.push(`console error: ${message.text()}`);
  });
}

/** Opens the Agent page, trying again while the control plane is briefly unreachable. */
async function open(target: Page, path = agentPath): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await target
      .goto(`${base}${path}`, { waitUntil: "load", timeout: 120_000 })
      .catch(() => null);
    if (response && response.status() < 500 && (await target.locator(".nz-agent").count()) > 0) {
      return;
    }
    await target.waitForTimeout(3_000);
  }
  throw new Error(`The Agent page didn't load at ${path}.`);
}

async function newPage(
  width = 1440,
  theme = "dusk",
): Promise<{ context: BrowserContext; page: Page }> {
  const created = await browser.newContext({
    viewport: { width, height: width < 700 ? 812 : 900 },
  });
  await created.addInitScript(`(() => {
    for (const [owner, name] of [[Crypto.prototype, "randomUUID"], [Crypto.prototype, "subtle"], [Navigator.prototype, "clipboard"]]) {
      try { delete owner[name]; } catch {}
    }
  })();`);
  await created.addCookies([
    { name: "nz_session", value: agent.owner.sessionToken(), url: base },
    { name: "nz_theme", value: theme, url: base },
  ]);
  const opened = await created.newPage();
  watch(opened);
  return { context: created, page: opened };
}

async function send(target: Page, text: string): Promise<void> {
  const box = target.locator("#nz-composer-input");
  await box.fill(text);
  await box.press("Enter");
}

async function lastTurnDone(target: Page, timeout = 120_000): Promise<void> {
  await target.locator(".nz-turn").last().locator(".nz-turn-foot").waitFor({ timeout });
}

function sessionIdOf(target: Page): string {
  const id = new URL(target.url()).searchParams.get("session");
  if (!id) throw new Error(`no session in ${target.url()}`);
  return id;
}

/** Sends a message through the API and waits until its turn is finished, with its follow-ups. */
async function askAndWait(text: string): Promise<string> {
  const sent = await agent.owner.call<{ session: { id: string } }>("POST", "/agent/messages", {
    text,
  });
  for (let i = 0; i < 200; i++) {
    const detail = await agent.owner.call<{
      turns: { state: string; events: { type: string }[] }[];
    }>("GET", `/agent/sessions/${sent.session.id}`);
    const turn = detail.turns.at(-1);
    if (turn?.state === "finished" && turn.events.some((event) => event.type === "suggestions")) {
      return sent.session.id;
    }
    await Bun.sleep(300);
  }
  throw new Error(`"${text}" never finished.`);
}

interface Reach {
  name: string;
  pointer: boolean;
  keyboard: boolean;
  screenReader: boolean;
}

/**
 * The chat's controls wholly in view outside the phone slide-over, and for each whether a tap
 * at its middle lands on it, the Tab key gets to it (starting from `from` and going round the
 * whole page) and the accessibility tree has it.
 */
async function reachChat(target: Page, from: string): Promise<Reach[]> {
  const names = await target.evaluate(() => {
    for (const el of document.querySelectorAll("[data-reach]")) el.removeAttribute("data-reach");
    const scroller = document.querySelector(".nz-chat-scroll")?.getBoundingClientRect();
    const found: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      ".nz-chat a[href], .nz-chat button, .nz-chat textarea, .nz-chat input",
    )) {
      if (el.closest(".nz-sheet-layer") || (el as HTMLButtonElement).disabled) continue;
      if (!el.checkVisibility() || el.closest(".nz-visually-hidden")) continue;
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2 || box.top < 0 || box.left < 0) continue;
      if (box.bottom > innerHeight || box.right > innerWidth) continue;
      if (scroller && el.closest(".nz-chat-scroll")) {
        if (box.top < scroller.top || box.bottom > scroller.bottom) continue;
      }
      el.dataset.reach = String(found.length);
      const label = el.getAttribute("aria-label") || el.title || el.textContent || el.tagName;
      found.push(label.trim().replace(/\s+/g, " "));
    }
    return found;
  });
  const pointer = await target.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-reach]")).map((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit !== null && el.contains(hit);
    }),
  );
  const stops = await target.evaluate(
    () =>
      document.querySelectorAll("a[href], button, input, textarea, select, [tabindex]").length + 10,
  );
  // Tabbing to a control out of view scrolls the chat to it; it goes back where it was after.
  const scrolled = await target.evaluate(
    () => document.querySelector(".nz-chat-scroll")?.scrollTop ?? 0,
  );
  await target.locator(from).first().focus();
  const tabbed = new Set<string>();
  for (let press = 0; press < stops; press++) {
    await target.keyboard.press("Tab");
    const at = await target.evaluate(() => document.activeElement?.getAttribute("data-reach"));
    if (at) tabbed.add(at);
  }
  await target.evaluate((top) => {
    const scroller = document.querySelector(".nz-chat-scroll");
    if (scroller) scroller.scrollTop = top;
  }, scrolled);
  await target.waitForTimeout(100);
  const cdp = await target.context().newCDPSession(target);
  await cdp.send("DOM.enable");
  await cdp.send("Accessibility.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  const reach: Reach[] = [];
  for (const [index, name] of names.entries()) {
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: `[data-reach="${index}"]`,
    });
    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
      nodeId,
      fetchRelatives: false,
    });
    reach.push({
      name,
      pointer: pointer[index] === true,
      keyboard: tabbed.has(String(index)),
      screenReader: nodes[0] !== undefined && !nodes[0].ignored,
    });
  }
  await cdp.detach();
  return reach;
}

/** Every text column of the Agent's tables and the audit record (spec 19.8 acceptance). */
async function everythingStored(): Promise<string> {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${agent.stack.databaseName}`;
  const db = new SQL(url.toString());
  try {
    const parts: string[] = [];
    for (const table of [
      "agent_session",
      "agent_message",
      "agent_turn",
      "agent_event",
      "agent_model_item",
      "audit_event",
    ]) {
      const rows = (await db.unsafe(`select row_to_json(t)::text as row from ${table} t`)) as {
        row: string;
      }[];
      for (const row of rows) parts.push(row.row);
    }
    return parts.join("\n");
  } finally {
    await db.close();
  }
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  const dev = process.env.E2E_CONSOLE === "dev";
  if (!dev && process.env.E2E_SKIP_BUILD !== "1") await $`bun run build`.cwd(CONSOLE_ROOT).quiet();
  gitea = startFakeGitea();
  agent = await startAgentStack({ console: dev ? "dev" : "built", label: "e2e" });
  base = agent.stack.consoleUrl;
  agentPath = `/${agent.workspace}/dashboard/agent`;
  browser = await chromium.launch();
  ({ page } = await newPage());
}, 600_000);

afterAll(async () => {
  await browser?.close();
  await agent?.stop();
  gitea?.stop();
}, 300_000);

describe("the Agent chat", () => {
  test("a three-step turn shows its steps as one list in order with targets under the work line, and the same after a reload", async () => {
    await open(page);
    await page.locator(".nz-greeting").waitFor();
    // The thinking line shows within 200ms of sending (spec 23.5), measured inside the page.
    await page.locator("#nz-composer-input").fill("Please do three steps for me");
    const shownAfter = await page.evaluate(
      () =>
        new Promise<number>((done) => {
          const box = document.querySelector("#nz-composer-input") as HTMLTextAreaElement;
          const start = performance.now();
          const observer = new MutationObserver(() => {
            if (!document.querySelector('.nz-status[data-state="working"]')) return;
            observer.disconnect();
            done(performance.now() - start);
          });
          observer.observe(document.body, { childList: true, subtree: true });
          box.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
        }),
    );
    expect(shownAfter).toBeLessThan(200);
    expect(await page.locator('.nz-status[data-state="working"] .nz-mark').count()).toBe(1);
    await lastTurnDone(page);
    // The steps in a row are one list under a hairline, each with its target (spec 35.2).
    const turn = page.locator(".nz-turn").last();
    expect(await turn.locator(".nz-steplist").count()).toBe(1);
    const rows = await turn.locator(".nz-action-row").allTextContents();
    expect(rows).toEqual([
      "Listed projects1 project",
      "Listed servers1 server",
      "Read projectShop",
    ]);
    // The work line leads the answer; the words come before and after the steps.
    const order = await turn
      .locator(".nz-answer > *")
      .evaluateAll((nodes) => nodes.map((node) => node.className.split(" ")[0]));
    expect(order[0]).toBe("nz-status");
    expect(order.indexOf("nz-answer-text")).toBeLessThan(order.indexOf("nz-steplist"));
    expect(order.lastIndexOf("nz-answer-text")).toBeGreaterThan(order.indexOf("nz-steplist"));
    const worked = turn.locator('.nz-status[data-state="done"] .nz-status-label');
    const footer = await worked.textContent();
    expect(footer).toMatch(/^Worked for \d+s · 3 steps$/);
    // When the question was sent and the answer finished, both shown (spec 35.2).
    expect(await turn.locator(".nz-q-time").textContent()).toMatch(/^(Just now|\d+ seconds ago)$/);
    expect(await turn.locator(".nz-turn-time").textContent()).toMatch(
      /^(Just now|\d+ seconds ago)$/,
    );
    expect(await turn.locator(".nz-turn-time").getAttribute("title")).toMatch(/\d{4}/);
    expect(await page.locator('.nz-turn-actions button[aria-label="Retry"]').count()).toBe(0);
    expect(await page.locator('.nz-turn-actions button[aria-label="Edit"]').count()).toBe(1);
    await page.waitForTimeout(400);
    expect(await page.locator('.nz-status[data-state="working"]').count()).toBe(0);
    await page.locator(".nz-md-table table").waitFor();
    await page.locator(".nz-suggested").waitFor({ timeout: 15_000 });
    await page.screenshot({ path: resolve(SHOTS, "e2e-three-steps.png") });

    // Reply quotes the answer into the message box (spec 35.2).
    await turn.locator('.nz-turn-actions button[aria-label="Reply"]').click();
    await page.locator(".nz-quote-chip").waitFor();
    expect(await page.locator(".nz-quote-text").textContent()).toContain(
      "Let me look at your projects",
    );
    await page.locator('.nz-quote-chip button[aria-label="Remove the quote"]').click();
    await page.locator(".nz-quote-chip").waitFor({ state: "hidden" });
    // Selected words bring up the toolbar above them: Ask Agent quotes them, Copy copies them.
    await page.evaluate(() => {
      const text = document.querySelector(".nz-answer-text");
      if (!text) throw new Error("no answer text");
      const range = document.createRange();
      range.selectNodeContents(text);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
    });
    const bar = page.locator(".nz-ask-selection");
    await bar.waitFor();
    expect(await bar.locator("button").allTextContents()).toEqual(["Ask Agent", "Copy"]);
    const words = await page.locator(".nz-answer-text").first().boundingBox();
    const barBox = await bar.boundingBox();
    expect((barBox?.y ?? 0) + (barBox?.height ?? 0)).toBeLessThanOrEqual((words?.y ?? 0) + 1);
    await bar.locator("button", { hasText: "Ask Agent" }).click();
    await bar.waitFor({ state: "hidden" });
    expect(await page.locator(".nz-quote-text").textContent()).toContain(
      "Let me look at your projects",
    );
    await page.locator('.nz-quote-chip button[aria-label="Remove the quote"]').click();

    await open(page, `${agentPath}?session=${sessionIdOf(page)}`);
    const again = page.locator(".nz-turn").last();
    await again.locator(".nz-action-row").first().waitFor();
    expect(await again.locator(".nz-action-row").allTextContents()).toEqual(rows);
    // The open session's name is the page's one main heading (63.7).
    expect(await page.locator("h1").count()).toBe(1);
    expect((await page.locator("h1").textContent())?.trim()).toBeTruthy();
    expect(
      await again.locator('.nz-status[data-state="done"] .nz-status-label').textContent(),
    ).toBe(footer);
    expect(rows.join(" ")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  }, 300_000);

  test("Stop ends a running answer; a failed one offers Retry", async () => {
    await open(page);
    await send(page, "Give me a slow answer");
    await page.locator(".nz-answer-text").nth(1).waitFor({ timeout: 90_000 });
    await page.locator("[data-stop]").click();
    await lastTurnDone(page, 90_000);
    expect(
      await page
        .locator(".nz-turn")
        .last()
        .locator('.nz-status[data-state="done"] .nz-status-label')
        .textContent(),
    ).toMatch(/^Stopped after \d+s$/);
    expect(await page.locator('.nz-turn-actions button[aria-label="Retry"]').count()).toBe(1);

    await open(page);
    await send(page, "This one is broken");
    await page.locator(".nz-answer-error").waitFor({ timeout: 90_000 });
    await lastTurnDone(page);
    expect(await page.locator('.nz-turn-actions button[aria-label="Retry"]').count()).toBe(1);
    // Errors stay red after a reload.
    await open(page, `${agentPath}?session=${sessionIdOf(page)}`);
    await page.locator(".nz-answer-error").waitFor();
  }, 300_000);

  test("closing the page mid-turn and opening the session again replays, then follows live", async () => {
    const first = await newPage();
    await open(first.page);
    await send(first.page, "Another slow answer please");
    await first.page.locator(".nz-answer-text").nth(1).waitFor({ timeout: 90_000 });
    const sessionId = sessionIdOf(first.page);
    const before = (await first.page.locator(".nz-answer-text").nth(1).textContent()) ?? "";
    await first.context.close();

    const second = await newPage();
    await open(second.page, `${agentPath}?session=${sessionId}`);
    const text = second.page.locator(".nz-answer-text").nth(1);
    await text.waitFor();
    expect(((await text.textContent()) ?? "").startsWith(before.slice(0, 30))).toBe(true);
    await second.page.locator('.nz-status[data-state="working"]').waitFor();
    const replayed = ((await text.textContent()) ?? "").length;
    await second.page.waitForFunction(
      (count) =>
        (document.querySelectorAll(".nz-answer-text")[1]?.textContent ?? "").length > count + 40,
      replayed,
      { timeout: 60_000 },
    );
    await second.page.screenshot({ path: resolve(SHOTS, "e2e-rejoined.png") });
    await second.page.locator("[data-stop]").click();
    await lastTurnDone(second.page, 90_000);
    await second.context.close();
  }, 300_000);

  test("the variables form saves to the service and no stored message holds the values", async () => {
    await open(page);
    await send(page, "Set the variables for web");
    const form = page.locator(".nz-chatform-card", { hasText: "Variables for web" });
    await form.waitFor({ timeout: 90_000 });
    expect(
      await page.locator('.nz-status[data-state="waiting"] .nz-status-label').textContent(),
    ).toBe("Waiting for the variables");
    const values = form.locator(".nz-chatvar-value");
    expect(await values.first().getAttribute("type")).toBe("password");
    // Which buttons there are says where the form stands (spec 62.4): nothing filled in, some of
    // it, and all of it. This one saves without a deploy.
    const buttons = () => form.locator(".nz-chatform-actions .nz-btn").allTextContents();
    expect(await buttons()).toEqual(["Go on without them"]);
    await values.nth(1).fill("half");
    expect(await buttons()).toEqual(["Save anyway", "Go on without them"]);
    const missing = form.locator(".nz-chatvar-missing");
    expect(await missing.textContent()).toBe("1 still empty");
    expect(await missing.getAttribute("title")).toBe("DATABASE_URL");
    // What the first button does is said at the end of the row, never between the two (66.4).
    expect(
      await form
        .locator(".nz-chatform-actions > :last-child")
        .getByRole("button", { name: "What Save anyway does" })
        .count(),
    ).toBe(1);
    // It leads to the box.
    await missing.click();
    expect(await values.first().evaluate((node) => node === document.activeElement)).toBe(true);
    await values.nth(1).fill("");
    // A pasted env file fills the rows and reports by line number only.
    await values.first().focus();
    await page.evaluate(() => {
      const target = document.activeElement as HTMLInputElement;
      const data = new DataTransfer();
      data.setData(
        "text",
        "DATABASE_URL=postgres://u:MARKER-PASTED-7731@db/app\nbroken line\nEXTRA_FLAG=on\n",
      );
      target.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await form.locator(".nz-inline-note").waitFor();
    expect(await form.locator(".nz-chatform-hint").textContent()).toBe(
      "Filled 1 value and added 1 variable from the paste.",
    );
    expect(await form.locator(".nz-inline-note").textContent()).toBe(
      "Line 2 was left out: it isn't NAME=value.",
    );
    await page.screenshot({ path: resolve(SHOTS, "e2e-variables-some.png") });
    await values.nth(1).fill("tok-MARKER-TYPED-5512");
    expect(await form.locator(".nz-chatvar-counter").textContent()).toBe("3 of 3 set");
    await form.locator("button", { hasText: "Show values" }).click();
    expect(await values.first().getAttribute("type")).toBe("text");
    expect(await buttons()).toEqual(["Save"]);
    await page.screenshot({ path: resolve(SHOTS, "e2e-variables-form.png") });
    await form.locator("button", { hasText: /^Save$/ }).click();
    await page
      .locator(".nz-chatform-done", { hasText: "Saved 3 variables" })
      .waitFor({ timeout: 90_000 });
    await lastTurnDone(page);

    const saved = await agent.owner.call<{ own: { variables: { name: string }[] } }>(
      "GET",
      `/services/${agent.serviceId}/variables`,
    );
    expect(saved.own.variables.map((variable) => variable.name).sort()).toEqual([
      "API_TOKEN",
      "DATABASE_URL",
      "EXTRA_FLAG",
    ]);
    const stored = await everythingStored();
    expect(stored).toContain("DATABASE_URL");
    for (const marker of ["MARKER-PASTED-7731", "MARKER-TYPED-5512"]) {
      expect(stored).not.toContain(marker);
      expect(agent.model.allText()).not.toContain(marker);
    }
    // The page forgot them too.
    expect(await page.content()).not.toContain("MARKER-");
  }, 300_000);

  test("spec 62.4: an .env file fills the form, and the deploy can go on without the rest", async () => {
    await open(page);
    await send(page, "Set the variables for web and deploy it");
    const form = page.locator(".nz-chatform-card", { hasText: "Variables for web" });
    await form.waitFor({ timeout: 90_000 });
    const buttons = () => form.locator(".nz-chatform-actions .nz-btn").allTextContents();
    expect(await buttons()).toEqual(["Deploy without them"]);
    await form.locator("[data-env-file]").setInputFiles({
      name: ".env.production",
      mimeType: "application/octet-stream",
      buffer: Buffer.from("# the shop\nAPI_TOKEN=tok-MARKER-FILE-2290\nLOG_LEVEL=info\n"),
    });
    await form
      .locator(".nz-chatform-hint", {
        hasText: "Filled 1 value and added 1 variable from .env.production.",
      })
      .waitFor();
    expect(await form.locator(".nz-inline-note").count()).toBe(0);
    expect(await form.locator(".nz-chatvar-missing").getAttribute("title")).toBe("DATABASE_URL");
    expect(await buttons()).toEqual(["Deploy anyway", "Deploy without them"]);
    // With every value in, there is only Deploy.
    const first = form.locator(".nz-chatvar-value").first();
    await first.fill("postgres://db/app");
    expect(await buttons()).toEqual(["Deploy"]);
    await first.fill("");
    await form.getByRole("button", { name: "Deploy anyway", exact: true }).click();
    await page
      .locator(".nz-chatform-done", { hasText: "Saved 2 variables" })
      .waitFor({ timeout: 90_000 });
    await lastTurnDone(page);
    expect(await everythingStored()).not.toContain("MARKER-FILE-2290");
  }, 300_000);

  test("the permission card: Allow and continue", async () => {
    await open(page);
    await send(page, "Please list my keys");
    const card = page.locator(".nz-permission");
    await card.waitFor({ timeout: 90_000 });
    await lastTurnDone(page);
    expect(await page.locator(".nz-action-chip--needs_permission").count()).toBe(1);
    expect(await card.textContent()).toContain("Read SSH keys");
    await page.screenshot({ path: resolve(SHOTS, "e2e-permission-card.png") });
    await card.locator("button", { hasText: "Allow and continue" }).click();
    await page
      .locator(".nz-bubble", { hasText: 'Allowed "Read SSH keys". Please continue.' })
      .waitFor();
    await card.locator(".nz-chatform-done", { hasText: "Allowed" }).waitFor();
    await lastTurnDone(page);
    expect(await page.locator(".nz-turn").last().textContent()).toContain(
      "You have no SSH keys yet.",
    );
    const policies = await agent.owner.call<{ switches: Record<string, boolean> }>(
      "GET",
      "/workspace/agent-policies",
    );
    expect(policies.switches["ssh-keys.read"]).toBe(true);
  }, 300_000);

  test("a Git import without a provider shows Connect links that come back to this chat", async () => {
    await open(page);
    await page.locator(".nz-starter", { hasText: "Deploy a Git repository" }).click();
    const links = page.locator(".nz-picker a.nz-picker-option");
    await links.first().waitFor({ timeout: 90_000 });
    expect(await links.allTextContents()).toEqual([
      "Connect GitHub",
      "Connect GitLab",
      "Connect Bitbucket",
      "Connect Gitea",
    ]);
    const sessionId = sessionIdOf(page);
    const href = (await links.first().getAttribute("href")) ?? "";
    expect(href).toStartWith(`/${agent.workspace}/dashboard/settings/git-providers?connect=github`);
    const back = new URL(href, base).searchParams.get("return");
    expect(back).toBe(`${agentPath}?session=${sessionId}`);
    // The chat's own address opens that chat, still waiting on the Connect form.
    const other = await newPage();
    await open(other.page, back as string);
    await other.page.locator(".nz-picker a.nz-picker-option").first().waitFor();
    expect(
      await other.page
        .locator('.nz-sessions--column .nz-session-row[aria-current="page"]')
        .evaluate((row) => row.closest(".nz-session")?.getAttribute("data-session")),
    ).toBe(sessionId);
    expect(await other.page.locator(".nz-bubble").first().textContent()).toBe(
      "Deploy a Git repository",
    );
    await other.context.close();
  }, 300_000);

  test("spec 62.2, 62.3: connecting in its own window, the chat goes on by itself to a project of the person's own", async () => {
    await open(page);
    await page.locator(".nz-starter", { hasText: "Deploy a Git repository" }).click();
    const connect = page.locator("a.nz-picker-option", { hasText: "Connect Gitea" });
    await connect.waitFor({ timeout: 90_000 });
    // The other way in is right there: the link of a public repository.
    const paste = page.getByRole("button", { name: "Paste a link" });
    expect(await paste.getAttribute("aria-expanded")).toBe("false");
    expect(await page.getByLabel("The repository's link").count()).toBe(0);
    await paste.click();
    await page.getByLabel("The repository's link").waitFor();
    await page.keyboard.press("Escape");
    await page.getByLabel("The repository's link").waitFor({ state: "detached" });
    expect(await paste.evaluate((node) => node === document.activeElement)).toBe(true);
    const at = page.url();
    const [popup] = await Promise.all([page.waitForEvent("popup"), connect.click()]);
    watch(popup);
    const dialog = popup.locator("#nz-git-connect-gitea");
    await dialog.waitFor({ state: "visible", timeout: 60_000 });
    await dialog.locator('input[name="name"]').fill("Team Gitea");
    await dialog.locator('input[name="url"]').fill(gitea.base);
    await dialog.locator('input[name="clientId"]').fill(gitea.hosts.gitea.clientId);
    await dialog.locator('input[name="clientSecret"]').fill(gitea.hosts.gitea.clientSecret);
    await Promise.all([
      popup.waitForEvent("close", { timeout: 60_000 }),
      dialog.getByRole("button", { name: "Save and connect" }).click(),
    ]);
    // Nothing was pressed in the chat: it saw the account and asks for the repository.
    await page.getByText("Connected Team Gitea", { exact: true }).waitFor({ timeout: 30_000 });
    expect(page.url()).toBe(at);
    const repository = page.locator(".nz-picker", { hasText: "Choose the repository to deploy" });
    // However few there are, repositories are a dropdown (66.3).
    await repository.getByRole("button", { name: "Choose a repository" }).click();
    await repository.getByRole("option", { name: "team/web" }).click();
    const branch = page.locator(".nz-picker", { hasText: "Which branch of team/web" });
    await branch.getByRole("button", { name: "main" }).click();
    // The project: one that is there, or a new one, whose name field comes in on click (66.4).
    const project = page.locator(".nz-picker", { hasText: "Which project should web go in?" });
    const create = project.getByRole("button", { name: "New project" });
    await create.waitFor({ timeout: 90_000 });
    const name = page.getByLabel("Name of the new project");
    expect(await name.count()).toBe(0);
    await page.screenshot({ path: resolve(SHOTS, "e2e-which-project.png") });
    await create.click();
    await name.waitFor();
    expect(await name.inputValue()).toBe("web");
    expect(await name.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.waitForTimeout(400);
    await page.screenshot({ path: resolve(SHOTS, "e2e-new-project.png") });
    await name.fill("Night Owl");
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    await page.locator(".nz-bubble", { hasText: "Night Owl" }).waitFor({ timeout: 90_000 });
    // Nothing is ready to take it: what was picked waits, and goes on once a server is (62.1).
    const server = page.locator(".nz-picker", { hasText: "No server is ready yet" });
    await server.getByRole("link", { name: "Open Servers" }).waitFor({ timeout: 90_000 });
    await page.screenshot({ path: resolve(SHOTS, "e2e-no-server.png") });
    const made = async () =>
      (await agent.owner.call<{ projects: { name: string }[] }>("GET", "/projects")).projects.some(
        (project) => project.name === "Night Owl",
      );
    expect(await made()).toBe(false);
    const norwood = await addFakeServer(agent.stack.controlUrl, agent.owner, { name: "Norwood" });
    try {
      await server.getByRole("button", { name: "Check again" }).click();
      const deadline = Date.now() + 60_000;
      while (!(await made()) && Date.now() < deadline) await Bun.sleep(200);
      expect(await made()).toBe(true);
      if ((await page.locator("[data-stop]").count()) > 0) {
        await page.locator("[data-stop]").click();
      }
    } finally {
      await norwood.close();
    }
  }, 300_000);

  test("attachments: a text file uploads, an env file is refused with its reason", async () => {
    await open(page);
    const input = page.locator(".nz-composer input[type=file]");
    await input.setInputFiles([
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Deploy notes\n") },
      { name: ".env", mimeType: "text/plain", buffer: Buffer.from("SECRET=1\n") },
    ]);
    await page.locator('.nz-attach-chip[data-state="done"]').waitFor({ timeout: 20_000 });
    const refused = page.locator('.nz-attach-chip[data-state="failed"]');
    expect(await refused.getAttribute("title")).toContain("Env files can hold secrets");
    await refused.locator("button").click();
    await send(page, "What do these notes say?");
    await page.locator(".nz-question .nz-file-chip", { hasText: "notes.txt" }).waitFor();
    await lastTurnDone(page);
  }, 300_000);

  test("a project and a server picked from + are attached, not typed, and go with the message (spec 51.6)", async () => {
    await open(page);
    const box = page.locator("#nz-composer-input");
    const chips = page.locator(".nz-composer [data-place]");
    const pick = async (list: "Projects" | "Servers", name: string) => {
      await page.getByRole("button", { name: "Add files and more" }).click();
      await page.getByRole("menuitem", { name: list }).click();
      await page.getByRole("menu", { name: list }).getByText(name, { exact: true }).click();
      await page.locator(".nz-plus-menu").waitFor({ state: "detached" });
    };
    await pick("Projects", "Shop");
    await pick("Servers", "Nearzero host");
    expect(await chips.allTextContents()).toEqual(["Shop", "Nearzero host"]);
    expect(await box.inputValue()).toBe("");
    // Its × takes one away, and picking it again brings it back.
    await page.getByRole("button", { name: "Remove Shop" }).click();
    expect(await chips.allTextContents()).toEqual(["Nearzero host"]);
    await pick("Projects", "Shop");
    await send(page, "What runs here?");
    const sent = page.locator(".nz-question").last();
    await sent.locator('[data-place="project"]', { hasText: "Shop" }).waitFor();
    await sent.locator('[data-place="server"]', { hasText: "Nearzero host" }).waitFor();
    expect(await sent.textContent()).not.toContain("the Shop project");
    expect(await chips.count()).toBe(0);
    await lastTurnDone(page);
    await page.reload();
    await sent.locator('[data-place="project"]', { hasText: "Shop" }).waitFor();
  }, 300_000);

  test("sessions: rename, move, drag and delete", async () => {
    await open(page);
    const list = page.locator(".nz-sessions--column .nz-session-items").first();
    const rows = list.locator(":scope > .nz-session");
    const ids = async () =>
      rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-session")));
    const before = await ids();
    expect(before.length).toBeGreaterThanOrEqual(5);

    // Rename by double-click: the name opens selected; Enter saves; empty is refused.
    const first = rows.first();
    await first.locator(".nz-session-link").dblclick();
    const field = first.locator(".nz-session-rename input");
    await field.fill("");
    await field.press("Enter");
    expect(await first.locator(".nz-field-error").textContent()).toBe(
      "Enter a name for the session.",
    );
    await field.fill("Renamed in the browser");
    await field.press("Enter");
    await first.locator(".nz-session-title", { hasText: "Renamed in the browser" }).waitFor();
    const listed = await agent.owner.call<{ sessions: { id: string; title: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(listed.sessions[0]?.title).toBe("Renamed in the browser");

    // Move down from the ⋯ menu.
    await first.hover();
    await first.locator(".nz-session-more").click();
    const moved = page.waitForResponse((response) =>
      response.url().endsWith("/agent/sessions/order"),
    );
    await page.locator(".nz-session-menu [role=menuitem]", { hasText: "Move down" }).click();
    expect((await moved).status()).toBe(200);
    await page.waitForFunction(
      (id) =>
        document
          .querySelectorAll(".nz-sessions--column .nz-session-items")[0]
          ?.children[1]?.getAttribute("data-session") === id,
      before[0],
    );
    const afterMove = await agent.owner.call<{ sessions: { id: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(afterMove.sessions.slice(0, 2).map((session) => session.id)).toEqual([
      before[1] as string,
      before[0] as string,
    ]);

    // Drag the last row to the top; Escape during a drag puts it back.
    const current = await ids();
    const lastRow = rows.last().locator(".nz-session-row");
    const box = (await lastRow.boundingBox()) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    const topBox = (await rows.first().boundingBox()) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + box.height / 2 - 2);
    await page.mouse.move(box.x + 60, topBox.y + 2, { steps: 8 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await ids()).toEqual(current);
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + box.height / 2 - 2);
    await page.mouse.move(box.x + 60, topBox.y + 2, { steps: 8 });
    const dragged = page.waitForResponse((response) =>
      response.url().endsWith("/agent/sessions/order"),
    );
    await page.mouse.up();
    expect((await dragged).status()).toBe(200);
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(".nz-sessions--column .nz-session-items > .nz-session")
          ?.getAttribute("data-session") === id,
      current.at(-1),
    );
    const afterDrag = await agent.owner.call<{ sessions: { id: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(afterDrag.sessions[0]?.id).toBe(current.at(-1) as string);

    // Delete with the inline confirm.
    const victim = rows.nth(1);
    const victimId = await victim.getAttribute("data-session");
    const title = (await victim.locator(".nz-session-title").textContent()) ?? "";
    await victim.hover();
    await victim.locator(".nz-session-more").click();
    await page.locator(".nz-session-menu [role=menuitem]", { hasText: "Delete…" }).click();
    expect(await victim.locator(".nz-session-confirm p").textContent()).toBe(
      `Delete "${title}"? Its messages and files are deleted. This can't be undone.`,
    );
    await victim.locator(".nz-session-confirm button", { hasText: "Delete" }).click();
    await page
      .locator(`.nz-sessions--column [data-session="${victimId}"]`)
      .waitFor({ state: "detached" });
    const afterDelete = await agent.owner.call<{ sessions: { id: string }[] }>(
      "GET",
      "/agent/sessions",
    );
    expect(afterDelete.sessions.some((session) => session.id === victimId)).toBe(false);
  }, 300_000);

  test("phones: the list slides over the chat and picking a session closes it", async () => {
    const phone = await newPage(375);
    await open(phone.page);
    expect(await phone.page.locator(".nz-secondary--sessions").isVisible()).toBe(false);
    await phone.page.locator(".nz-chat-bar button", { hasText: "Chat history" }).click();
    const layer = phone.page.locator(".nz-sheet-layer");
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.waitForTimeout(260);
    const panel = (await phone.page.locator(".nz-sheet-panel").boundingBox()) as { width: number };
    expect(panel.width).toBeLessThanOrEqual(Math.min(288, 375 * 0.85) + 1);
    await phone.page.screenshot({ path: resolve(SHOTS, "e2e-phone-history.png") });
    await phone.page.mouse.click(360, 400);
    expect(await layer.getAttribute("data-open")).toBe("false");
    await phone.page.locator(".nz-chat-bar button", { hasText: "Chat history" }).click();
    await phone.page.locator(".nz-sheet-panel .nz-session-link").first().click();
    expect(await layer.getAttribute("data-open")).toBe("false");
    await phone.page.locator(".nz-turn").first().waitFor();
    const width = await phone.page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.documentElement.clientWidth,
    ]);
    expect(width[0]).toBeLessThanOrEqual((width[1] as number) + 1);
    await phone.context.close();
  }, 300_000);

  test("phones: with the list open the chat behind it is out of reach, and closing it gives it back", async () => {
    const sessionId = await askAndWait("Please do three steps for me");
    const phone = await newPage(375, "light");
    await open(phone.page, `${agentPath}?session=${sessionId}`);
    await phone.page.locator(".nz-suggested").waitFor({ timeout: 15_000 });
    await phone.page.waitForTimeout(300);
    const layer = phone.page.locator(".nz-sheet-layer");
    const history = phone.page.locator(".nz-chat-bar button", { hasText: "Chat history" });
    const before = await reachChat(phone.page, ".nz-chat-bar button");
    // The chat bar, the steps, Copy and Edit, the follow-ups and the message box.
    expect(before.length).toBeGreaterThanOrEqual(10);
    expect(before.map((control) => control.name)).toContain("Chat history");
    // The turn's three steps, each its own line in one list (spec 35.2).
    // How many projects and servers there are is up to the tests before this one.
    const names = before.map((control) => control.name).join("\n");
    for (const step of [
      /^Listed projects\d+ projects?$/m,
      /^Listed servers\d+ servers?$/m,
      /^Read projectShop$/m,
    ]) {
      expect(names).toMatch(step);
    }
    expect(before.filter((c) => !(c.pointer && c.keyboard && c.screenReader))).toEqual([]);

    await history.click();
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.waitForTimeout(260);
    // Not one of them can be tapped, tabbed to or found by a screen reader.
    const behind = await reachChat(phone.page, ".nz-sheet-panel a");
    expect(behind.map((control) => control.name)).toEqual(before.map((control) => control.name));
    expect(behind.filter((c) => c.pointer || c.keyboard || c.screenReader)).toEqual([]);
    expect(await layer.getAttribute("data-open")).toBe("true");
    // So the sweep counts none of them as covered (sweep/phone.ts).
    const problems = await phone.page.evaluate(phoneProblems);
    expect(problems.filter((problem) => problem.startsWith("covered control"))).toEqual([]);

    // Escape closes it: focus is back on the history button and everything is reachable again.
    await phone.page.locator(".nz-sheet-panel a").first().focus();
    await phone.page.keyboard.press("Escape");
    expect(await layer.getAttribute("data-open")).toBe("false");
    await phone.page.waitForTimeout(220);
    expect(
      await phone.page.evaluate(() => {
        const active = document.activeElement;
        // While the mouse rests on the button, its hover tip holds the title (hover-tips.ts).
        return active?.getAttribute("title") ?? active?.getAttribute("data-nz-title") ?? null;
      }),
    ).toBe("Chat history");
    const after = await reachChat(phone.page, ".nz-chat-bar button");
    expect(after).toEqual(before);

    // The header's menu sheet opened over the list takes Escape first; the list waits its turn.
    await history.click();
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.getByRole("button", { name: "Open menu" }).click();
    await phone.page.locator("#nz-nav-sheet[open]").waitFor();
    await phone.page.waitForTimeout(260);
    await phone.page.keyboard.press("Escape");
    await phone.page.waitForFunction(
      () => !(document.querySelector("#nz-nav-sheet") as HTMLDialogElement | null)?.open,
    );
    expect(await layer.getAttribute("data-open")).toBe("true");
    await phone.page.keyboard.press("Escape");
    expect(await layer.getAttribute("data-open")).toBe("false");

    // Widened past 720px with the list open, the list closes and leaves nothing out of reach.
    await history.click();
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "true",
    );
    await phone.page.setViewportSize({ width: 1024, height: 812 });
    await phone.page.waitForFunction(
      () => document.querySelector(".nz-sheet-layer")?.getAttribute("data-open") === "false",
    );
    expect(await phone.page.locator(".nz-chat [inert]:not(.nz-sheet-panel)").count()).toBe(0);
    await phone.context.close();
  }, 300_000);

  test("a running turn's last step, scrolled up to while text streams in, stays clear of the bars", async () => {
    const measure = (target: Page) =>
      target.evaluate(() => {
        const scroller = document.querySelector(".nz-chat-scroll") as HTMLElement;
        const step = document.querySelector(".nz-action-row") as HTMLElement;
        const view = scroller.getBoundingClientRect();
        const box = step.getBoundingClientRect();
        const bar = document.querySelector(".nz-chat-bar")?.getBoundingClientRect();
        const dock = document.querySelector(".nz-dock")?.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {
          top: Math.round(box.top),
          shown: box.top >= view.top && box.bottom <= view.bottom,
          // Clear of the 34px chat bar (phones; it has no height elsewhere) and the message box.
          clear:
            (!bar || bar.height === 0 || box.top >= bar.bottom) &&
            (!dock || box.bottom <= dock.top),
          tappable: hit !== null && step.contains(hit),
          end: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
          text: document.querySelector(".nz-answer")?.textContent?.length ?? 0,
        };
      });
    for (const width of [375, 768, 1024, 1440]) {
      // A step, then an answer streaming a part every 20ms, as fast as models stream.
      agent.model.queue.push(
        { deltas: ["Working on it.\n\n"], toolCalls: [{ name: "list_projects", arguments: {} }] },
        {
          deltas: Array.from(
            { length: 3_000 },
            (_, index) => `Part ${index + 1} of a long reply. `,
          ),
          delayMs: 20,
        },
      );
      const sent = await agent.owner.call<{ session: { id: string }; turn: { id: string } }>(
        "POST",
        "/agent/messages",
        { text: "Stream a long answer" },
      );
      const viewer = await newPage(width, "light");
      try {
        await open(viewer.page, `${agentPath}?session=${sent.session.id}`);
        await viewer.page.locator("[data-stop]").waitFor({ timeout: 60_000 });
        // It follows the newest text, so the step goes up out of view.
        await viewer.page.waitForFunction(
          () => {
            const scroller = document.querySelector(".nz-chat-scroll");
            const step = document.querySelector(".nz-action-row");
            if (!scroller || !step) return false;
            return step.getBoundingClientRect().bottom < scroller.getBoundingClientRect().top;
          },
          null,
          { timeout: 60_000 },
        );
        expect((await measure(viewer.page)).end).toBeLessThan(48);
        // Scrolling up in small steps, as a trackpad does, gets back to it.
        const chat = (await viewer.page.locator(".nz-chat-scroll").boundingBox()) as {
          x: number;
          y: number;
          width: number;
          height: number;
        };
        await viewer.page.mouse.move(chat.x + chat.width / 2, chat.y + chat.height / 2);
        let reached = false;
        for (let tick = 0; tick < 1_500 && !reached; tick++) {
          await viewer.page.mouse.wheel(0, -10);
          await viewer.page.waitForTimeout(16);
          reached = (await measure(viewer.page)).shown;
        }
        expect({ width, reached }).toEqual({ width, reached: true });
        await viewer.page.waitForTimeout(300);
        const there = await measure(viewer.page);
        expect({ width, shown: there.shown, clear: there.clear, tappable: there.tappable }).toEqual(
          { width, shown: true, clear: true, tappable: true },
        );
        // Text keeps streaming in below, and the step stays where the person put it.
        await viewer.page.waitForTimeout(1_500);
        const later = await measure(viewer.page);
        expect(later.text).toBeGreaterThan(there.text + 200);
        expect({ width, ...later, text: 0, end: 0 }).toEqual({ width, ...there, text: 0, end: 0 });
        // Scrolling up showed "Jump to latest" (spec 19.6), which follows the newest text again.
        await viewer.page.locator(".nz-jump").click();
        await viewer.page.waitForTimeout(500);
        expect((await measure(viewer.page)).end).toBeLessThan(48);
      } finally {
        await viewer.context.close();
        await agent.owner.call("POST", `/agent/turns/${sent.turn.id}/stop`).catch(() => null);
      }
    }
  }, 600_000);

  test("a command that changes a server waits for Run command; a dangerous one says why (spec 34.4)", async () => {
    // A server that refuses SSH, added for this test only: the suites on this stack count on
    // there being no SSH key and no server but the host, so both go again at the end.
    const keys = await generateKeyPair("ed25519", "edge-1");
    const key = await agent.owner.call<{ key: { id: string } }>("POST", "/ssh-keys", {
      name: "edge-1 key",
      ...keys,
    });
    const server = await agent.owner.call<{ server: { id: string } }>("POST", "/servers", {
      name: "edge-1",
      sshKeyId: key.key.id,
      address: "127.0.0.1",
      port: 9,
      sshUser: "deploy",
    });
    try {
      await open(page);
      await send(page, "Restart nginx on edge-1");
      const card = page.locator(".nz-command-card").last();
      await card.waitFor({ timeout: 90_000 });
      expect(await card.locator(".nz-chatform-title").textContent()).toBe(
        "Run on edge-1 as deploy?",
      );
      expect(await card.locator(".nz-command-text").textContent()).toBe(
        "sudo systemctl restart nginx && systemctl is-active nginx",
      );
      // Coloured like every command to run (spec 45.5): the programs and the operator.
      expect(await card.locator(".nz-cmd-command").allTextContents()).toEqual([
        "sudo",
        "systemctl",
        "systemctl",
      ]);
      expect(await card.locator(".nz-cmd-operator").allTextContents()).toEqual(["&&"]);
      expect(await card.textContent()).toContain(
        "Restart nginx so it loads the new configuration.",
      );
      expect(await card.locator(".nz-command-warning").count()).toBe(0);
      expect(await card.getAttribute("class")).not.toContain("nz-chatform-card--danger");
      expect(
        await page.locator('.nz-status[data-state="waiting"] .nz-status-label').textContent(),
      ).toBe("Waiting for you to run the command or not");
      await page.screenshot({ path: resolve(SHOTS, "e2e-server-command-card.png") });
      await card.locator("button", { hasText: "Don't run" }).click();
      await page.locator(".nz-bubble", { hasText: "Don't run it" }).last().waitFor();
      await lastTurnDone(page);
      expect(await page.locator(".nz-turn").last().textContent()).toContain(
        "OK, I left nginx as it is.",
      );

      await send(page, "Delete the old site on edge-1");
      const danger = page.locator(".nz-command-card").last();
      await danger.locator(".nz-command-warning").waitFor({ timeout: 90_000 });
      expect(await danger.getAttribute("class")).toContain("nz-chatform-card--danger");
      expect(await danger.locator(".nz-command-warning").textContent()).toContain(
        "can't be undone",
      );
      expect(await danger.locator("button.nz-btn--danger").textContent()).toBe("Run command");
      await page.screenshot({ path: resolve(SHOTS, "e2e-server-command-dangerous.png") });
      const phone = await newPage(390);
      try {
        await open(phone.page, `${agentPath}?session=${sessionIdOf(page)}`);
        const small = phone.page.locator(".nz-command-card").last();
        await small.waitFor({ timeout: 90_000 });
        const box = await small.boundingBox();
        expect(box?.width ?? 999).toBeLessThanOrEqual(390);
        await phone.page.screenshot({ path: resolve(SHOTS, "e2e-server-command-phone.png") });
      } finally {
        await phone.context.close();
      }
      await danger.locator("button", { hasText: "Run command" }).click();
      await page.locator(".nz-bubble", { hasText: "Run it" }).last().waitFor();
      await lastTurnDone(page);
      expect(await page.locator(".nz-turn").last().textContent()).toContain(
        "I couldn't sign in to edge-1, so nothing ran.",
      );
      // The command's row failed, saying why.
      expect(await page.locator(".nz-action-chip--failed").count()).toBe(1);
      expect(await page.locator(".nz-agent").textContent()).toContain(
        "Couldn't connect to your server at 127.0.0.1:9 (connection refused).",
      );
      await page.screenshot({ path: resolve(SHOTS, "e2e-server-command-ran.png") });
    } finally {
      const url = new URL(ADMIN_URL);
      url.pathname = `/${agent.stack.databaseName}`;
      const db = new SQL(url.toString());
      try {
        await db`delete from server where id = ${server.server.id}`;
        await db`delete from ssh_key where id = ${key.key.id}`;
      } finally {
        await db.close();
      }
    }
  }, 400_000);

  test("an owner reads everyone's sessions, page by page; a member sees only their own (spec 60.7, 61.1)", async () => {
    const email = "mia@example.com";
    const password = "member-password-1";
    const added = await agent.owner.call<{ member: { person: { id: string } } }>(
      "POST",
      "/workspace/members",
      { email, name: "Mia Moreno", role: "member", policyIds: [], password },
    );
    const mia = await ApiSession.signIn(base, email, password);
    const sent = await mia.call<{ session: { id: string } }>("POST", "/agent/messages", {
      text: "hello from Mia",
    });
    // Older ones, more than the list holds at once.
    const url = new URL(ADMIN_URL);
    url.pathname = `/${agent.stack.databaseName}`;
    const db = new SQL(url.toString());
    try {
      await db`insert into agent_session (workspace_id, author_id, title, title_source, last_message_at, position)
        select id, ${added.member.person.id}, 'Older question ' || n, 'person', now() - n * interval '1 day', -n
        from workspace, generate_series(1, 55) n where slug = ${agent.workspace}`;
    } finally {
      await db.close();
    }
    const mine = await newPage(1440, "light");
    const theirs = await newPage(1440, "light");
    try {
      await open(mine.page);
      // The same list is in the phone's slide-over too; this is the one beside the chat.
      const beside = mine.page.locator(".nz-secondary--sessions");
      const hers = beside.getByRole("list", { name: "Mia Moreno's sessions" });
      const whose = beside.getByRole("combobox", { name: "Whose sessions" });
      // The list opens on the owner's own; the dropdown under New session has the others by name.
      expect(await hers.count()).toBe(0);
      expect(await whose.locator("option").allTextContents()).toEqual([
        "Your sessions",
        "Mia Moreno",
      ]);
      await whose.selectOption({ label: "Mia Moreno" });
      await hers.locator(".nz-session").first().waitFor();
      expect(await beside.getByRole("list", { name: "Your sessions" }).count()).toBe(0);
      expect(await hers.locator(".nz-session").count()).toBe(50);
      const row = hers.locator(`[data-session="${sent.session.id}"]`);
      // An answer to her is no news to the owner: no dot.
      expect(await hers.locator('.nz-session-mark:not([data-tone="none"])').count()).toBe(0);
      // Read only: nothing to rename, move, share or delete it with.
      expect(await row.locator(".nz-session-more, .nz-session-grip").count()).toBe(0);
      await row.locator(".nz-session-link").click();
      await mine.page.locator(".nz-turn").first().waitFor();
      expect(await mine.page.locator(".nz-thread-note").first().textContent()).toContain(
        "This is Mia Moreno's session.",
      );
      expect(await mine.page.locator("#nz-composer-input").isDisabled()).toBe(true);
      expect(await whose.locator("option:checked").textContent()).toBe("Mia Moreno");
      await beside.getByRole("button", { name: "Show more" }).click();
      await hers.locator(".nz-session").nth(55).waitFor();
      expect(await hers.locator(".nz-session").count()).toBe(56);
      expect(await beside.getByRole("button", { name: "Show more" }).count()).toBe(0);
      await mine.page.screenshot({ path: resolve(SHOTS, "e2e-everyone.png") });
      // Someone else's chat opened by its address is on the list it's in.
      await mine.page.reload();
      await hers.locator(".nz-session").first().waitFor();
      await whose.selectOption({ label: "Your sessions" });
      await beside.getByRole("list", { name: "Your sessions" }).waitFor();
      expect(await hers.count()).toBe(0);

      await theirs.context.addCookies([
        { name: "nz_session", value: mia.sessionToken(), url: base },
      ]);
      await open(theirs.page);
      const answered = theirs.page.locator(
        `.nz-secondary--sessions [data-session="${sent.session.id}"]`,
      );
      await answered.waitFor();
      // Nobody shared one with them, so there is nobody to choose.
      expect(await theirs.page.locator(".nz-sessions-whose").count()).toBe(0);
      // The dot says the Agent answered; a click takes it away, and it stays read.
      const dot = answered.locator(".nz-session-mark");
      expect(await dot.getAttribute("aria-label")).toBe("New answer");
      await theirs.page.screenshot({ path: resolve(SHOTS, "e2e-unread.png") });
      await answered.locator(".nz-session-link").click();
      await answered.locator('.nz-session-mark[data-tone="none"]').waitFor();
      await theirs.page.locator(".nz-turn").first().waitFor();
      await theirs.page.waitForLoadState("networkidle");
      await open(theirs.page);
      await answered.waitFor();
      expect(await dot.getAttribute("data-tone")).toBe("none");
    } finally {
      await mine.context.close();
      await theirs.context.close();
    }
  }, 300_000);

  test("two services of one name are asked about with buttons; a name that isn't there is no failure (spec 62.1)", async () => {
    const blog = await agent.owner.call<{ environmentId: string }>("POST", "/projects", {
      name: "Blog",
    });
    await serviceOnHost(agent.stack, agent.owner, blog.environmentId, {
      kind: "application",
      name: "web",
      settings: { servicePort: 3000 },
    });
    await open(page);
    agent.model.queue.push(
      { toolCalls: [{ name: "read_service", arguments: { service: "web" } }] },
      { deltas: ["The blog's web has no deployment yet."] },
    );
    await send(page, "How is web doing?");
    const question = page.locator(".nz-picker", { hasText: "Which service do you mean?" });
    const blogWeb = question.getByRole("button", { name: /web \(Blog/ });
    await blogWeb.waitFor({ timeout: 90_000 });
    expect(await question.getByRole("button", { name: /web \(Shop/ }).isVisible()).toBe(true);
    await page.screenshot({ path: resolve(SHOTS, "e2e-which-service.png") });
    await blogWeb.click();
    await page.getByText("The blog's web has no deployment yet.").waitFor({ timeout: 90_000 });
    await lastTurnDone(page);
    expect(await page.locator('.nz-action[data-state="failed"]').count()).toBe(0);

    await open(page);
    agent.model.queue.push(
      { toolCalls: [{ name: "read_service", arguments: { service: "payments" } }] },
      { deltas: ["There is no service called payments. You have web in Shop and in Blog."] },
    );
    await send(page, "How is payments doing?");
    await lastTurnDone(page);
    const row = page.locator('.nz-action[data-state="not_found"]');
    await row.waitFor();
    expect(await row.locator(".nz-action-chip").textContent()).toBe("Not found");
    // Why is there for whoever opens it, and nothing on the page is red.
    expect(await row.locator(".nz-action-reason").first().isVisible()).toBe(false);
    expect(await page.locator('.nz-action[data-state="failed"]').count()).toBe(0);
    await page.screenshot({ path: resolve(SHOTS, "e2e-not-found.png") });
    await row.getByRole("button").click();
    await row.getByText(/you can open matches "payments"/).waitFor();
  }, 300_000);

  test("no script or console errors along the way", () => {
    if (serverFailures.length > 0) {
      console.log(`${serverFailures.length} request(s) failed on the server side during the run.`);
    }
    expect(problems).toEqual([]);
  });
});
