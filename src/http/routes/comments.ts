import { Hono } from "hono";
import { z } from "zod";
import * as comments from "../../services/comments.js";
import type { Ctx } from "../../services/context.js";
import { actorOf, type Env } from "../env.js";
import { body } from "../validate.js";

/** Under /api/projects: the discussion on one artifact. */
export function commentRoutes(ctx: Ctx) {
  const app = new Hono<Env>();
  const base = "/:project/artifacts/:artifact/comments";
  const text = z.string().max(comments.MAX_COMMENT_CHARS + 100);

  app.get(base, (c) =>
    c.json({ comments: comments.listComments(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact")) }),
  );

  app.post(base, async (c) => {
    const input = await body(c, z.object({ body: text, version: z.number().int().positive().optional() }));
    return c.json({ comment: comments.addComment(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact"), input) }, 201);
  });

  app.patch(`${base}/:id`, async (c) => {
    const input = await body(c, z.object({ body: text }));
    return c.json({
      comment: comments.editComment(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact"), c.req.param("id"), input.body),
    });
  });

  app.delete(`${base}/:id`, (c) => {
    comments.deleteComment(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact"), c.req.param("id"));
    return c.body(null, 204);
  });

  return app;
}
