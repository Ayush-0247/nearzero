import { checkStatusSlug, type PublicStatusPage, SESSION_COOKIE } from "@nearzero/shared";
import { consoleData } from "./data/index.ts";
import { settingsPath } from "./routes.ts";

export interface StatusPreview {
  page: PublicStatusPage;
  /** Where it is published: the workspace's Settings → Status page. */
  settings: string | null;
}

/**
 * A status page that isn't published, for whoever may publish it (spec 60.6): an owner or admin
 * signed in to its workspace in this browser. Null for everyone else, whether the page exists or
 * not. Asked only once the public answer is that there's none, so a published page never reads
 * the session.
 */
export async function statusPreviewFor(
  host: Parameters<typeof consoleData>[0],
  name: string,
): Promise<StatusPreview | null> {
  const asked = checkStatusSlug(name);
  if (!asked.ok || !host.cookies.has(SESSION_COOKIE)) return null;
  try {
    const data = consoleData(host);
    const page = await data.statusPreview();
    if (page.slug !== asked.slug) return null;
    const session = await data.session();
    const slug = session.signedIn ? session.workspace?.slug : undefined;
    return { page, settings: slug ? settingsPath(slug, "status-page") : null };
  } catch {
    return null;
  }
}
