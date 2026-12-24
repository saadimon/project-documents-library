import { Hono } from "hono";
import { z } from "zod";
import { DOCUMENT_TYPES } from "../../lib/document-types.js";
import * as documents from "../../services/documents.js";
import type { Ctx } from "../../services/context.js";
import { searchDocuments } from "../../services/search.js";
import { dismissActivity, listActivity } from "../../services/activity.js";
import { getSuggestion, startSuggestion } from "../../services/suggest.js";
import { createUpload } from "../../services/uploads.js";
import * as tags from "../../services/tags.js";
import { actorOf, type Env } from "../env.js";
import { body, query } from "../validate.js";
import { searchQuery, toFilters } from "./projects.js";

/** Cross-project routes: uploads, search, reference resolution and the shared tag vocabulary. */
export function workspaceRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  /**
   * POST /api/uploads with the file as the raw body (any Content-Type). Streams to disk up
   * to MAX_DOCUMENT_BYTES and returns an upload id to pass as `upload` when saving.
   */
  app.post("/uploads", async (c) => c.json(await createUpload(ctx, actorOf(c), c.req.raw.body), 201));

  /**
   * Fills in the new-document form from an upload (or pasted text): starts a job and returns
   * its id; GET /api/suggestions/:id until it is done, as it can take minutes on a local model.
   */
  app.post("/suggestions", async (c) => {
    const input = await body(
      c,
      z.object({
        upload: z.string().max(100).optional(),
        content: z.string().max(200_000).optional(),
        filename: z.string().max(255).optional(),
        mimeType: z.string().max(255).optional(),
        project: z.string().max(100).optional(),
        engine: z.enum(["claude", "local"]),
      }),
    );
    return c.json(startSuggestion(ctx, actorOf(c), input), 202);
  });

  app.get("/suggestions/:id", (c) => c.json(getSuggestion(ctx, actorOf(c), c.req.param("id"))));

  /** The person's background jobs (drafts being filled in, summaries), for notifications. */
  app.get("/activity", (c) => c.json({ activity: listActivity(actorOf(c)) }));

  app.delete("/activity/:id", (c) => {
    dismissActivity(actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/search", async (c) => c.json(await searchDocuments(ctx, actorOf(c), toFilters(query(c, searchQuery)))));

  /** GET /api/resolve?ref=project/document@v3 */
  app.get("/resolve", (c) => {
    const { ref } = query(c, z.object({ ref: z.string().min(3).max(200) }));
    return c.json({ document: documents.resolveRef(ctx, actorOf(c), ref) });
  });

  app.get("/types", (c) => {
    actorOf(c);
    return c.json({
      types: Object.entries(DOCUMENT_TYPES).map(([name, mimeType]) => ({ name, mimeType })),
    });
  });

  app.get("/tags", (c) => {
    const q = query(c, z.object({ prefix: z.string().max(64).optional() }));
    return c.json({ tags: tags.listTags(ctx, actorOf(c), q) });
  });

  /** Admin: rename a tag everywhere (merging into the new name if it already exists). */
  app.patch("/tags/:tag", async (c) => {
    const { name } = await body(c, z.object({ name: z.string().min(1).max(64) }));
    return c.json(tags.renameTag(ctx, actorOf(c), c.req.param("tag"), name));
  });

  app.delete("/tags/:tag", (c) => {
    tags.deleteTag(ctx, actorOf(c), c.req.param("tag"));
    return c.body(null, 204);
  });

  return app;
}
