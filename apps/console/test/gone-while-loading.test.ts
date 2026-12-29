import { describe, expect, test } from "bun:test";
import type { AstroGlobal } from "astro";
import { ApiError, unlessGone } from "../src/lib/api-error.ts";
import type { DashboardContext } from "../src/lib/page.ts";
import { loadProjectPage, loadService, type ProjectPage } from "../src/lib/project-page.ts";

/**
 * A project or a service deleted while one of its pages is loading: the page goes where it goes
 * for one already gone, instead of failing with "Something went wrong".
 */

const refused = (code: string, status: number) =>
  new ApiError({ status, code, message: "This doesn't exist in this workspace." });
const gone = () => refused("not_found", 404);

const astro = {
  params: { workspace: "acme", project: "p1", environment: "e1", service: "s1" },
  redirect: (to: string) => new Response(null, { status: 302, headers: { location: to } }),
} as unknown as AstroGlobal;

const context = (data: Record<string, unknown>) =>
  ({ workspace: { slug: "acme" }, data }) as unknown as DashboardContext;

describe("something deleted while its page is loading", () => {
  test("a read of it answers nothing, and any other refusal is still an error", async () => {
    expect(await unlessGone(Promise.resolve("here"))).toBe("here");
    expect(await unlessGone(Promise.reject(gone()))).toBeNull();
    await expect(unlessGone(Promise.reject(refused("forbidden", 403)))).rejects.toThrow();
    await expect(unlessGone(Promise.reject(new Error("broken")))).rejects.toThrow("broken");
  });

  test("a project gone between its two reads goes back to Projects", async () => {
    const answer = await loadProjectPage(
      astro,
      context({
        project: async () => ({ id: "p1", environments: [] }),
        environments: () => Promise.reject(gone()),
      }),
    );
    expect(answer).toBeInstanceOf(Response);
    expect((answer as Response).headers.get("location")).toBe("/acme/dashboard/projects");
  });

  test("a service that is gone goes back to its project's services", async () => {
    const page = {
      ctx: context({ service: async () => null }),
      project: { id: "p1" },
      environment: { id: "e1" },
    } as unknown as ProjectPage;
    const answer = await loadService(astro, page);
    expect((answer as Response).headers.get("location")).toBe(
      "/acme/dashboard/projects/p1/e1/services",
    );
  });
});
