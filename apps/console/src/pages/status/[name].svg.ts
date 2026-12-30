import { overallText, overallTone, STATUS_PAGE_TEXT } from "@nearzero/shared";
import type { APIRoute } from "astro";
import { statusBySlug } from "../../lib/public-status.ts";
import { statusBadge } from "../../lib/status-badge.ts";

/**
 * The status page as a badge: /status/<name>.svg, with the page's own overall line and color.
 * Kept for a minute, as often as the services are checked. Unlike the page and its data it has no
 * preview for whoever may publish it: caches between here and a README would show it to everyone.
 */
export const GET: APIRoute = async ({ params }) => {
  const refuse = (status: number, message: string) =>
    new Response(`${message}\n`, {
      status,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  try {
    const page = await statusBySlug(params.name ?? "");
    if (!page) return refuse(404, STATUS_PAGE_TEXT.notFound);
    return new Response(statusBadge(overallText(page.services), overallTone(page.services)), {
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "public, max-age=60",
      },
    });
  } catch {
    return refuse(503, "The status page couldn't be read. Try again in a minute.");
  }
};
