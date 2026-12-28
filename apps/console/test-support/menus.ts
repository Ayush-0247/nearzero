import type { Locator } from "playwright";

/**
 * Menus in the console's browser checks. A menu is placed, then shown, by its toggle event
 * (client/menus.ts), a moment after the click that opens it: until then it is open but hidden,
 * so reading its items right after the click can find none. menuItems waits for them to show.
 */

/**
 * Clicks the button that opens a menu (its popovertarget) and reads the items the menu shows,
 * once the first one does. Fails, rather than answering [], when the menu never shows any.
 */
export async function menuItems(opener: Locator): Promise<string[]> {
  await opener.click();
  const id = await opener.getAttribute("popovertarget");
  if (!id) throw new Error("This button doesn't open a menu (it has no popovertarget).");
  const menu = opener.page().locator(`[id="${id}"]`);
  const shown = menu.locator('[role="menuitem"]:visible');
  await shown.first().waitFor({ state: "visible" });
  return (await shown.allTextContents()).map((item) => item.trim());
}

/** Opens a row's three dots (spec 66.10) and picks one of its actions by its whole name. */
export async function rowAction(row: Locator, item: string): Promise<void> {
  const opener = row.getByRole("button", { name: /^Actions for/ });
  const id = await opener.getAttribute("popovertarget");
  if (!id) throw new Error("This row has no menu.");
  await opener.click();
  await row
    .page()
    .locator(`[id="${id}"]`)
    .getByRole("menuitem", { name: item, exact: true })
    .click();
}
