import { Hono } from "hono";
import { z } from "zod";
import { ARTIFACT_TYPES } from "../../lib/artifact-types.js";
import * as artifacts from "../../services/artifacts.js";
import type { Ctx } from "../../services/context.js";
import { searchArtifacts } from "../../services/search.js";
import * as tags from "../../services/tags.js";
import { actorOf, type Env } from "../env.js";
import { body, query } from "../validate.js";
import { searchQuery, toFilters } from "./projects.js";

/** Cross-project routes: search, reference resolution and the shared tag vocabulary. */
export function workspaceRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  app.get("/search", async (c) => c.json(await searchArtifacts(ctx, actorOf(c), toFilters(query(c, searchQuery)))));

  /** GET /api/resolve?ref=project/artifact@v3 */
  app.get("/resolve", (c) => {
    const { ref } = query(c, z.object({ ref: z.string().min(3).max(200) }));
    return c.json({ artifact: artifacts.resolveRef(ctx, actorOf(c), ref) });
  });

  app.get("/types", (c) => {
    actorOf(c);
    return c.json({
      types: Object.entries(ARTIFACT_TYPES).map(([name, mimeType]) => ({ name, mimeType })),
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
