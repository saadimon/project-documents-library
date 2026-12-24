import { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../services/context.js";
import * as shares from "../../services/shares.js";
import { actorOf, type Env } from "../env.js";
import { body } from "../validate.js";

/** Under /api/projects: share links for one document. */
export function shareRoutes(ctx: Ctx) {
  const app = new Hono<Env>();
  const base = "/:project/documents/:document/shares";

  app.get(base, (c) =>
    c.json({ shares: shares.listShares(ctx, actorOf(c), c.req.param("project"), c.req.param("document")) }),
  );

  app.post(base, async (c) => {
    const input = await body(
      c,
      z.object({
        version: z.number().int().positive().nullable().default(null),
        expiresInDays: z.number().int().min(1).max(365).nullable().default(null),
      }),
    );
    return c.json({ share: shares.createShare(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), input) }, 201);
  });

  app.delete(`${base}/:id`, (c) => {
    shares.revokeShare(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), c.req.param("id"));
    return c.body(null, 204);
  });

  return app;
}
