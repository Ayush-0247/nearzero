import { Hono } from "hono";
import { workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import type { ControlServices } from "../services.ts";
import { dismissGuide, endStarNote, guideFor } from "./state.ts";

/** The first deployment's guide and its thank you (spec 57; docs/api/projects.md). */
export function firstDeploymentRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/first-deployment", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ guide: await guideFor(services, actor) });
  });

  app.post("/first-deployment/dismiss", async (c) => {
    await dismissGuide(services.db, await workspaceActorFor(c, services));
    return c.json({ ok: true });
  });

  app.post("/first-deployment/star-note/end", async (c) => {
    const actor = await workspaceActorFor(c, services);
    await endStarNote(services.db, actor.personId);
    return c.json({ ok: true });
  });

  return app;
}
