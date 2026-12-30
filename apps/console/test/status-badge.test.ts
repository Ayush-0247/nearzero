import { afterEach, describe, expect, test } from "bun:test";
import type { PublicStatusPage, StatusState } from "@nearzero/shared";
import { statusBadge } from "../src/lib/status-badge.ts";
import { GET } from "../src/pages/status/[name].svg.ts";

/** The status page as a badge for a README: /status/<name>.svg. */

const COLORS: Record<StatusState, string> = { up: "#1a7f37", down: "#cf222e", nodata: "#59636e" };

/** WCAG contrast of white text on a color. */
function contrastWithWhite(color: string): number {
  const [red, green, blue] = [1, 3, 5].map((at) => {
    const part = Number.parseInt(color.slice(at, at + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 1.05 / (0.2126 * red + 0.7152 * green + 0.0722 * blue + 0.05);
}

describe("the badge", () => {
  test("shows its words on the state's color", () => {
    for (const tone of ["up", "down", "nodata"] as const) {
      const svg = statusBadge("Some words", tone);
      expect(svg).toContain(`fill="${COLORS[tone]}"`);
      expect(svg).toContain(">Some words</text>");
      expect(svg).toContain('aria-label="status: Some words"');
      for (const other of ["up", "down", "nodata"] as const) {
        if (other !== tone) expect(svg).not.toContain(COLORS[other]);
      }
    }
  });

  test("its text stands out from every color behind it", () => {
    const fills = (["up", "down", "nodata"] as const).flatMap((tone) =>
      [...statusBadge("x", tone).matchAll(/<rect[^>]* fill="(#[0-9a-f]{6})"/g)].map((m) => m[1]),
    );
    expect(fills).toHaveLength(6);
    for (const color of fills) expect(contrastWithWhite(color ?? "")).toBeGreaterThanOrEqual(4.5);
  });

  test("escapes the text everywhere it stands", () => {
    const svg = statusBadge(`<script>"a" & 'b'</script>`, "up");
    expect(svg).not.toContain("<script>");
    expect(svg).not.toContain(`"a"`);
    expect(
      svg.match(/&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;\/script&gt;/g),
    ).toHaveLength(3);
  });

  test("grows with its text and loads nothing from elsewhere", () => {
    const width = (svg: string) => Number(/ width="(\d+)"/.exec(svg)?.[1]);
    expect(width(statusBadge("12 services are down", "down"))).toBeGreaterThan(
      width(statusBadge("No data yet", "nodata")),
    );
    expect(statusBadge("x", "up").replace("http://www.w3.org/2000/svg", "")).not.toMatch(
      /https?:|href|@import/,
    );
  });
});

describe("/status/<name>.svg", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Asks for a badge while the control plane gives this answer. */
  async function ask(answer: () => Response | Promise<Response>) {
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      asked.push(new URL(String(input)).pathname);
      return answer();
    }) as unknown as typeof fetch;
    const context = { params: { name: "acme" } } as unknown as Parameters<typeof GET>[0];
    const response = (await GET(context)) as Response;
    return { response, body: await response.text(), asked };
  }

  const published = (...states: StatusState[]) => {
    const services = states.map((state) => ({ name: state, state }));
    return () => Response.json({ page: { services } as unknown as PublicStatusPage });
  };

  test("says what the page says, and may be kept for a minute", async () => {
    const { response, body, asked } = await ask(published("up", "up"));
    expect(asked).toEqual(["/api/v1/public/status/acme"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("image/svg+xml");
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect(body).toContain("All services are up");
    expect(body).toContain(COLORS.up);
  });

  test("is red with a service down, and gray without data", async () => {
    const down = await ask(published("up", "down", "nodata"));
    expect(down.body).toContain("1 service is down");
    expect(down.body).toContain(COLORS.down);
    const empty = await ask(published());
    expect(empty.body).toContain("No data yet");
    expect(empty.body).toContain(COLORS.nodata);
  });

  test("a page that isn't published is a 404 nobody keeps", async () => {
    const { response, body } = await ask(() => Response.json({}, { status: 404 }));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toBe("There's no status page here.\n");
  });

  test("a control plane that can't be reached is a 503 nobody keeps", async () => {
    const { response } = await ask(() => Promise.reject(new Error("refused")));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
