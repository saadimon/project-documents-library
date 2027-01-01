import { Hono } from "hono";
import { z } from "zod";
import * as comments from "../../services/comments.js";
import { mentionable, setProjectEmail, setWatching, watching } from "../../services/notifications.js";
import type { Ctx } from "../../services/context.js";
import { actorOf, type Env } from "../env.js";
import { body, query } from "../validate.js";

/** Under /api/projects: the discussion on one document, and watching it or its project. */
export function commentRoutes(ctx: Ctx) {
  const app = new Hono<Env>();
  const base = "/:project/documents/:document/comments";
  const text = z.string().max(comments.MAX_COMMENT_CHARS + 100);

  app.get(base, (c) =>
    c.json({ comments: comments.listComments(ctx, actorOf(c), c.req.param("project"), c.req.param("document")) }),
  );

  app.post(base, async (c) => {
    const input = await body(c, z.object({ body: text, version: z.number().int().positive().optional() }));
    return c.json({ comment: comments.addComment(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), input) }, 201);
  });

  app.patch(`${base}/:id`, async (c) => {
    const input = await body(c, z.object({ body: text }));
    return c.json({
      comment: comments.editComment(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), c.req.param("id"), input.body),
    });
  });

  app.delete(`${base}/:id`, (c) => {
    comments.deleteComment(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), c.req.param("id"));
    return c.body(null, 204);
  });

  /** The people a comment on this document can name with "@". */
  app.get("/:project/documents/:document/people", (c) =>
    c.json({ people: mentionable(ctx, actorOf(c), c.req.param("project"), c.req.param("document")) }),
  );

  /**
   * Whether the person watches the project and, with `document`, that document, and gets the
   * project's email. PUT changes one: `watching` for the project or the document named, or
   * `email` for the project.
   */
  const which = z.object({ document: z.string().max(100).optional() });
  app.get("/:project/watch", (c) => c.json(watching(ctx, actorOf(c), c.req.param("project"), query(c, which).document)));
  app.put("/:project/watch", async (c) => {
    const input = await body(c, which.extend({ watching: z.boolean().optional(), email: z.boolean().optional() }));
    const project = c.req.param("project");
    if (input.email !== undefined) return c.json(setProjectEmail(ctx, actorOf(c), project, input.email));
    return c.json(setWatching(ctx, actorOf(c), project, input.document, input.watching ?? true));
  });

  return app;
}
