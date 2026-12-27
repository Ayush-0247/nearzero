import { moveChoicesSchema, startMoveRequestSchema } from "@nearzero/shared";
import { Hono } from "hono";
import { workspaceActorFor } from "../http/actor.ts";
import type { AppEnv } from "../http/context.ts";
import { readBody } from "../http/validate.ts";
import { requireSession } from "../identity/sessions.ts";
import type { ControlServices } from "../services.ts";
import { cancelMove, getMove, latestMove, listMoveTargets, planMove, startMove } from "./runs.ts";

/** Moving a project to another workspace (spec 55.6). */
export function projectMoveRoutes(services: ControlServices): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/projects/:projectId/move-targets", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const targets = await listMoveTargets(
      services,
      actor,
      requireSession(c),
      c.req.param("projectId"),
    );
    return c.json({ targets });
  });

  app.post("/projects/:projectId/move-plan", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const choices = await readBody(c, moveChoicesSchema);
    const plan = await planMove(
      services,
      actor,
      requireSession(c),
      c.req.param("projectId"),
      choices,
      c.req.raw.signal,
    );
    return c.json({ plan });
  });

  app.post("/projects/:projectId/move", async (c) => {
    const actor = await workspaceActorFor(c, services);
    const input = await readBody(c, startMoveRequestSchema);
    const move = await startMove(
      services,
      actor,
      requireSession(c),
      c.req.param("projectId"),
      input,
    );
    return c.json({ move }, 202);
  });

  app.get("/projects/:projectId/move", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ move: await latestMove(services, actor, c.req.param("projectId")) });
  });

  app.get("/project-moves/:moveId", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ move: await getMove(services, actor, c.req.param("moveId")) });
  });

  app.post("/project-moves/:moveId/cancel", async (c) => {
    const actor = await workspaceActorFor(c, services);
    return c.json({ move: await cancelMove(services, actor, c.req.param("moveId")) });
  });

  return app;
}
