import type { APIRoute } from "astro";
import { statusByHost, statusBySlug } from "../../lib/public-status.ts";
import { statusPreviewFor } from "../../lib/status-preview.ts";

/**
 * The public status page's data (spec 47.2): what the page shows, for its own script every
 * minute and for other tools. /status/<name>.json, or /status.json on the page's own domain.
 * With `preview: true`, one that isn't public yet, for whoever may publish it (60.6).
 */
export const GET: APIRoute = async (context) => {
  const { params, locals } = context;
  const name = params.name ?? "";
  const host = name === "_own" ? locals.statusHost : undefined;
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  try {
    const page = host ? await statusByHost(host) : await statusBySlug(name);
    if (!page) {
      const preview = host ? null : await statusPreviewFor(context, name);
      if (preview) {
        return new Response(JSON.stringify({ page: preview.page, preview: true }), {
          status: 200,
          headers,
        });
      }
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: "There's no status page here." } }),
        { status: 404, headers },
      );
    }
    return new Response(JSON.stringify({ page }), { status: 200, headers });
  } catch {
    return new Response(
      JSON.stringify({
        error: {
          code: "control_unreachable",
          message: "The status page couldn't be read. Try again in a minute.",
        },
      }),
      { status: 503, headers },
    );
  }
};
