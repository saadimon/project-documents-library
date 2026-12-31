import { Hono } from "hono";
import { z } from "zod";
import * as brief from "../../services/brief.js";
import type { Ctx } from "../../services/context.js";
import { actorOf, type Env } from "../env.js";
import { body } from "../validate.js";

/** Under /api/projects: a project's brief, written by a model or by hand. */
export function briefRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  app.get("/:project/brief", (c) => c.json(brief.getBrief(ctx, actorOf(c), c.req.param("project"))));

  app.put("/:project/brief", async (c) => {
    const { text } = await body(c, z.object({ text: z.string().max(brief.MAX_BRIEF_CHARS) }));
    return c.json(brief.saveBrief(ctx, actorOf(c), c.req.param("project"), text));
  });

  /** Writes it in the background; GET …/brief shows who is at it, then the result. */
  app.post("/:project/brief/generate", async (c) => {
    const { engine, model } = await body(c, z.object({ engine: z.string().min(1).max(40), model: z.string().trim().min(1).max(100).optional() }));
    await brief.writeBrief(ctx, actorOf(c), c.req.param("project"), engine, model);
    return c.json({ started: true }, 202);
  });

  return app;
}
