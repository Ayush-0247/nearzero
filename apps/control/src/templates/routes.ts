import { createFromTemplateRequestSchema } from "@nearzero/shared";
import { Hono } from "hono";
import { workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import type { ControlServices } from "../services.ts";
import { TEMPLATES, templateView } from "./catalog.ts";
import { createFromTemplate } from "./create.ts";

/** Templates (spec 56; docs/api/templates.md): the list, and a service from one of them. */
export function templateRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/templates", async (c) => {
    await workspaceActorFor(c, services);
    return c.json({ templates: TEMPLATES.map(templateView) });
  });

  app.post("/environments/:environmentId/templates", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, createFromTemplateRequestSchema);
    const created = await createFromTemplate(services, actor, c.req.param("environmentId"), input, {
      deploy: true,
    });
    return c.json(created, 201);
  });

  return app;
}
