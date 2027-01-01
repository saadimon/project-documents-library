import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { DOCUMENT_TYPES } from "../../lib/document-types.js";
import * as documents from "../../services/documents.js";
import type { Ctx } from "../../services/context.js";
import { deleteSavedSearch, listSavedSearches, saveSearch } from "../../services/saved-searches.js";
import { searchAuthors, searchDocuments, searchOther } from "../../services/search.js";
import { dismissActivity, listActivity, stopActivity } from "../../services/activity.js";
import * as ask from "../../services/ask.js";
import { subscribe } from "../../services/live.js";
import { listNotifications, markRead } from "../../services/notifications.js";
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
        engine: z.string().min(1).max(40),
        model: z.string().trim().min(1).max(100).optional(),
      }),
    );
    return c.json(await startSuggestion(ctx, actorOf(c), input), 202);
  });

  app.get("/suggestions/:id", (c) => c.json(getSuggestion(ctx, actorOf(c), c.req.param("id"))));

  /**
   * Asks a question of one document, one project, or everything the person can see, in a new
   * conversation or an earlier one. The answer is written in the background: watch it at
   * GET /api/ask/turns/:id/events, or read it at GET /api/ask/turns/:id.
   */
  app.post("/ask", async (c) => {
    const input = await body(
      c,
      z.object({
        question: z.string().min(1).max(ask.MAX_QUESTION_CHARS),
        conversation: z.string().max(100).optional(),
        project: z.string().max(100).optional(),
        document: z.string().max(100).optional(),
        version: z.number().int().positive().optional(),
        engine: z.string().min(1).max(40),
        model: z.string().trim().min(1).max(100).optional(),
      }),
    );
    return c.json(await ask.startAsking(ctx, actorOf(c), input), 202);
  });

  const scope = z.object({ project: z.string().max(100).optional(), document: z.string().max(100).optional() });
  app.get("/ask/conversations", (c) => c.json({ conversations: ask.listConversations(ctx, actorOf(c), query(c, scope)) }));
  app.get("/ask/conversations/:id", (c) => c.json(ask.getConversation(ctx, actorOf(c), c.req.param("id"))));
  app.delete("/ask/conversations/:id", (c) => {
    ask.deleteConversation(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/ask/turns/:id", (c) => c.json(ask.getTurn(ctx, actorOf(c), c.req.param("id"))));
  app.post("/ask/turns/:id/stop", (c) => {
    ask.stopAsking(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  /** An answer as it is written: the turn so far each time there is more, then the finished turn. */
  app.get("/ask/turns/:id/events", (c) => {
    const actor = actorOf(c);
    const id = c.req.param("id");
    ask.getTurn(ctx, actor, id);
    return streamSSE(c, async (stream) => {
      let resolve = () => {};
      const ended = new Promise<void>((r) => (resolve = r));
      const send = () => {
        const turn = ask.getTurn(ctx, actor, id);
        // The stream closes only once the finished turn has gone out.
        void stream
          .writeSSE({ data: JSON.stringify(turn) })
          .catch(() => {})
          .then(() => turn.state !== "running" && resolve());
      };
      const off = ask.watchTurn(ctx, actor, id, send);
      stream.onAbort(resolve);
      // A local model can load for a minute before its first word; proxies close a silent connection.
      const alive = setInterval(() => void stream.write(": keep-alive\n\n").catch(() => {}), 25_000);
      try {
        send();
        await ended;
      } finally {
        clearInterval(alive);
        off();
      }
    });
  });

  /** The person's background jobs (drafts being filled in, summaries), for notifications. */
  app.get("/activity", (c) => c.json({ activity: listActivity(ctx, actorOf(c)) }));

  /** Stops one of the person's running jobs; what it had already saved stays. */
  app.post("/activity/:id/stop", (c) => {
    stopActivity(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  app.delete("/activity/:id", (c) => {
    dismissActivity(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  /**
   * Live updates, as server-sent events: `{"project": slug}` when something the person can see
   * in a project changed, `{"activity": true}` when one of their own jobs moved. The page then
   * fetches what it shows again. Each stream ends after a quarter of an hour and the browser
   * reconnects, so a stream never outlives a sign-out or a lost role by much.
   */
  /** What the person was told about documents and projects they watch, and comments naming them. */
  app.get("/notifications", (c) => c.json(listNotifications(ctx, actorOf(c))));
  /** Marks `ids` read, or every notification without them. */
  app.post("/notifications/read", async (c) => {
    const input = await body(c, z.object({ ids: z.array(z.string().max(100)).max(200).optional() }));
    markRead(ctx, actorOf(c), input.ids);
    return c.body(null, 204);
  });

  app.get("/events", (c) => {
    const actor = actorOf(c);
    return streamSSE(c, async (stream) => {
      const off = subscribe(
        actor,
        (event) => void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {}),
        () => void stream.close(),
      );
      stream.onAbort(off);
      try {
        // A comment line every 25 seconds keeps proxies from closing an idle connection.
        for (let i = 0; i < 36 && !stream.aborted && !stream.closed; i++) {
          await stream.sleep(25_000);
          await stream.write(": keep-alive\n\n");
        }
      } finally {
        off();
      }
    });
  });

  app.get("/search", async (c) => c.json(await searchDocuments(ctx, actorOf(c), toFilters(query(c, searchQuery)))));

  /** The tasks, comments and summaries matching the same words and filters. */
  app.get("/search/other", (c) => c.json(searchOther(ctx, actorOf(c), toFilters(query(c, searchQuery)))));
  app.get("/search/authors", (c) => c.json({ authors: searchAuthors(ctx, actorOf(c)) }));

  /** A person's own saved searches. */
  app.get("/searches", (c) => c.json({ searches: listSavedSearches(ctx, actorOf(c)) }));
  app.post("/searches", async (c) => {
    const input = await body(c, z.object({ name: z.string().max(80), query: z.string().max(2000) }));
    return c.json({ search: saveSearch(ctx, actorOf(c), input) }, 201);
  });
  app.delete("/searches/:id", (c) => {
    deleteSavedSearch(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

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
