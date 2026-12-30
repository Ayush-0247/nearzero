/**
 * A deploy's result in the browser tab: someone who looks at another tab while a deploy runs reads
 * "✓ Deployed · storefront · Nearzero" there when it ends. Only while the tab is in the
 * background, and the title is as it was once they come back to it.
 */

const DEPLOYED = "✓ Deployed · ";
const FAILED = "✗ Deploy failed · ";

/** The page's title with a deploy's result in front, or as it is when there is nothing to tell. */
export function deployResultTitle(title: string, status: string): string {
  const plain = withoutDeployResult(title);
  if (status === "failed") return FAILED + plain;
  // "not_running": the version is out, its containers are stopped (like the toast on the page).
  if (status === "active" || status === "not_running") return DEPLOYED + plain;
  return plain;
}

/** The page's title without a result in front. */
export function withoutDeployResult(title: string): string {
  const mark = [DEPLOYED, FAILED].find((text) => title.startsWith(text));
  return mark ? title.slice(mark.length) : title;
}

type TitledPage = Pick<Document, "title" | "visibilityState">;

/** The result the tab shows, until someone looks at it. */
let shown: string | null = null;

/** Shows how a deploy ended in the tab's title, when the tab is in the background. */
export function tellDeployInTitle(status: string, page: TitledPage = document): void {
  if (page.visibilityState !== "hidden") return;
  shown = status;
  page.title = deployResultTitle(page.title, status);
}

/**
 * Keeps the title right when the tab is looked at, and when the page is drawn again: after a
 * deploy it comes with its plain title, maybe before anyone is back.
 */
export function settleDeployTitle(page: TitledPage = document): void {
  if (shown === null) return;
  if (page.visibilityState === "hidden") {
    page.title = deployResultTitle(page.title, shown);
    return;
  }
  shown = null;
  page.title = withoutDeployResult(page.title);
}
