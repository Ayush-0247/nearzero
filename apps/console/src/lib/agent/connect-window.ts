/**
 * Connecting a Git account beside the chat (spec 62.2): the connect dialog opens in a small
 * window of its own, so the chat stays where it is and goes on once the account is there. The
 * window ends on a page that closes it. On a phone, or when the browser blocks the window, the
 * link opens as usual and comes back to the chat.
 */

const WIDTH = 620;
const HEIGHT = 780;

/** Where the window goes when connecting is done: "/acme/dashboard/connected". */
export function windowHref(href: string, origin: string): string {
  const url = new URL(href, origin);
  const workspace = url.pathname.split("/")[1] ?? "";
  url.searchParams.set("return", `/${workspace}/dashboard/connected`);
  return `${url.pathname}${url.search}`;
}

export function openConnectWindow(href: string): boolean {
  if (window.matchMedia("(pointer: coarse), (max-width: 719px)").matches) return false;
  const left = Math.max(0, window.screenX + (window.outerWidth - WIDTH) / 2);
  const top = Math.max(0, window.screenY + (window.outerHeight - HEIGHT) / 2);
  const opened = window.open(
    windowHref(href, window.location.origin),
    "nz-connect",
    `popup,width=${WIDTH},height=${HEIGHT},left=${Math.round(left)},top=${Math.round(top)}`,
  );
  opened?.focus();
  return opened !== null;
}
