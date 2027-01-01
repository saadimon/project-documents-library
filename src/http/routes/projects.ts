import { Hono } from "hono";
import { z } from "zod";
import { DOCUMENT_TYPE_NAMES } from "../../lib/document-types.js";
import { badRequest } from "../../lib/errors.js";
import { fileResponse } from "../../lib/file-response.js";
import { textState } from "../../services/extract.js";
import { engineForRun } from "../../services/claude-keys.js";
import { chooseSummary, editSummary, MAX_NOTE_CHARS, MAX_SUMMARY_CHARS, requestSummary, summaryHistory, summaryState } from "../../services/summaries.js";
import { fillDraft } from "../../services/suggest.js";
import * as documents from "../../services/documents.js";
import { searchDocuments, type SearchFilters } from "../../services/search.js";
import type { Ctx } from "../../services/context.js";
import * as projects from "../../services/projects.js";
import { actorOf, type Env } from "../env.js";
import { body, query } from "../validate.js";

const visibility = z.enum(["private", "workspace"]);
const documentType = z.enum(DOCUMENT_TYPE_NAMES);
const tagList = z.array(z.string().max(64)).max(50);
const sourceUrl = z.url().max(2048).nullable();

const saveSchema = z.object({
  slug: z.string().optional(),
  title: z.string().max(200).optional(),
  type: documentType.optional(),
  description: z.string().max(5000).optional(),
  sourceUrl: sourceUrl.optional(),
  tags: tagList.optional(),
  content: z.string().optional(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  upload: z.string().max(100).optional(),
  mimeType: z
    .string()
    .regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i, "must be a MIME type like text/html")
    .optional(),
  filename: z.string().max(255).optional(),
  draft: z.boolean().optional(),
  message: z.string().max(1000).optional(),
});

/** Query filters shared by document listing and workspace search. */
export const searchQuery = z.object({
  q: z.string().max(500).optional(),
  project: z.string().optional(),
  tag: z.union([z.string(), z.array(z.string())]).optional(),
  type: documentType.optional(),
  author: z.string().optional(),
  updatedSince: z.iso.datetime({ offset: true }).optional(),
  updatedBefore: z.iso.datetime({ offset: true }).optional(),
  minSize: z.coerce.number().int().min(0).optional(),
  maxSize: z.coerce.number().int().min(0).optional(),
  deleted: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export function toFilters(q: z.infer<typeof searchQuery>): SearchFilters {
  return {
    ...q,
    tags: q.tag === undefined ? undefined : Array.isArray(q.tag) ? q.tag : q.tag.split(","),
    deleted: q.deleted === "true",
  };
}

/** MIME types that are safe to show inline: they cannot run script. */
const INLINE_SAFE = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
]);

function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function projectRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  // -------------------------------------------------------------------- projects
  app.get("/", (c) => {
    const q = query(c, z.object({ archived: z.enum(["true", "false"]).optional() }));
    return c.json({
      projects: projects.listProjects(ctx, actorOf(c), { includeArchived: q.archived === "true" }),
    });
  });

  app.post("/", async (c) => {
    const input = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(100),
        slug: z.string().optional(),
        description: z.string().max(2000).optional(),
        visibility: visibility.default("private"),
      }),
    );
    return c.json({ project: projects.createProject(ctx, actorOf(c), input) }, 201);
  });

  app.get("/:project", (c) =>
    c.json({ project: projects.getProject(ctx, actorOf(c), c.req.param("project")) }),
  );

  app.patch("/:project", async (c) => {
    const patch = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(100).optional(),
        description: z.string().max(2000).optional(),
        visibility: visibility.optional(),
        archived: z.boolean().optional(),
        slug: z.never({ error: "Project slugs cannot be changed: document references depend on them" }).optional(),
      }),
    );
    return c.json({ project: projects.updateProject(ctx, actorOf(c), c.req.param("project"), patch) });
  });

  app.delete("/:project", (c) => {
    const slug = c.req.param("project");
    // Deleting is permanent, so the caller must repeat the slug to confirm.
    if (c.req.query("confirm") !== slug) {
      throw badRequest(`Permanent deletion: repeat the slug as ?confirm=${slug}`);
    }
    projects.deleteProject(ctx, actorOf(c), slug);
    return c.body(null, 204);
  });

  // --------------------------------------------------------------------- members
  app.get("/:project/members", (c) =>
    c.json({ members: projects.listMembers(ctx, actorOf(c), c.req.param("project")) }),
  );

  app.put("/:project/members/:userId", async (c) => {
    const input = await body(c, z.object({ role: z.enum(["owner", "editor", "viewer"]) }));
    const members = projects.setMember(
      ctx,
      actorOf(c),
      c.req.param("project"),
      c.req.param("userId"),
      input.role,
    );
    return c.json({ members });
  });

  app.delete("/:project/members/:userId", (c) => {
    projects.removeMember(ctx, actorOf(c), c.req.param("project"), c.req.param("userId"));
    return c.body(null, 204);
  });

  // ------------------------------------------------------------------- documents
  app.get("/:project/documents", async (c) => {
    const q = query(c, searchQuery.omit({ project: true }));
    return c.json(await searchDocuments(ctx, actorOf(c), { ...toFilters(q), project: c.req.param("project") }));
  });

  /** Create a new document. The slug is derived from the title unless given. */
  /**
   * With `autofill`, a model fills in what was left empty (title, description, tags) in the
   * background and writes the summary; the person follows it in their notifications.
   * `autofillModel` runs it on a Claude model other than their default.
   */
  app.post("/:project/documents", async (c) => {
    const { autofill, autofillModel, ...input } = await body(
      c,
      saveSchema.extend({ autofill: z.string().min(1).max(40).optional(), autofillModel: z.string().trim().min(1).max(100).optional() }),
    );
    const actor = actorOf(c);
    const engine = autofill ? await engineForRun(ctx, actor, autofill, autofillModel) : null; // refuse before saving if it can't run
    const saved = documents.saveDocument(ctx, actor, c.req.param("project"), input, "create");
    if (engine) {
      fillDraft(ctx, actor, saved.project, saved.slug, engine, {
        title: !!input.title?.trim(),
        description: !!input.description?.trim(),
        tags: !!input.tags?.length,
      });
    }
    return c.json({ document: saved }, 201);
  });

  /** Create the document at this slug, or add a new version if it exists. */
  app.put("/:project/documents/:document", async (c) => {
    const input = await body(c, saveSchema.omit({ slug: true }));
    const saved = documents.saveDocument(
      ctx,
      actorOf(c),
      c.req.param("project"),
      { ...input, slug: c.req.param("document") },
      "upsert",
    );
    return c.json({ document: saved }, saved.created ? 201 : 200);
  });

  app.get("/:project/documents/:document", (c) =>
    c.json({
      document: documents.getDocument(ctx, actorOf(c), c.req.param("project"), c.req.param("document")),
    }),
  );

  app.patch("/:project/documents/:document", async (c) => {
    const patch = await body(
      c,
      z.object({
        title: z.string().trim().min(1).max(200).optional(),
        type: documentType.optional(),
        description: z.string().max(5000).optional(),
        sourceUrl: sourceUrl.optional(),
        draft: z.boolean().optional(),
      }),
    );
    return c.json({
      document: documents.updateDocument(
        ctx,
        actorOf(c),
        c.req.param("project"),
        c.req.param("document"),
        patch,
      ),
    });
  });

  app.delete("/:project/documents/:document", (c) => {
    documents.deleteDocument(ctx, actorOf(c), c.req.param("project"), c.req.param("document"));
    return c.body(null, 204);
  });

  app.post("/:project/documents/:document/restore", (c) =>
    c.json({
      document: documents.restoreDocument(ctx, actorOf(c), c.req.param("project"), c.req.param("document")),
    }),
  );

  app.get("/:project/documents/:document/versions", (c) =>
    c.json({
      versions: documents.listVersions(ctx, actorOf(c), c.req.param("project"), c.req.param("document")),
    }),
  );

  /**
   * Raw content of the latest version, or of ?v=N. Documents are untrusted (HTML and SVG
   * can carry script), so responses are sandboxed by CSP, never MIME-sniffed, and
   * anything that could execute is served as a download, not rendered on our origin.
   */
  app.get("/:project/documents/:document/content", (c) => {
    const q = query(c, z.object({ v: z.coerce.number().int().positive().optional() }));
    const { file, version, document } = documents.getContent(
      ctx,
      actorOf(c),
      c.req.param("project"),
      c.req.param("document"),
      q.v,
    );
    const etag = `"${version.sha256}"`;
    const headers: Record<string, string> = {
      "Content-Type": version.mimeType.startsWith("text/") ? `${version.mimeType}; charset=utf-8` : version.mimeType,
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": contentDisposition(
        INLINE_SAFE.has(version.mimeType) ? "inline" : "attachment",
        version.filename ?? document.slug,
      ),
      "X-Document-Version": String(version.version),
      ETag: etag,
      "Cache-Control": q.v ? "private, max-age=31536000, immutable" : "private, no-cache",
    };
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, headers);
    return fileResponse(file, c.req.header("range"), headers);
  });

  /**
   * The text found in a binary version (PDF text, OCR, transcript), and where extraction
   * stands. For text formats it is the content itself, so `state` is "text".
   */
  app.get("/:project/documents/:document/text", (c) => {
    const q = query(c, z.object({ v: z.coerce.number().int().positive().optional() }));
    const { version, blobHash, document } = documents.getContent(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), q.v);
    return c.json({
      ...textState(ctx, version.mimeType, blobHash),
      summary: summaryState(ctx, document.type, version.mimeType, blobHash),
      summaryHistory: summaryHistory(ctx, blobHash),
    });
  });

  /** Summarizes a version now with the engine the person picks (their Claude, on their default model or the one given, or the local model). */
  app.post("/:project/documents/:document/summary", async (c) => {
    const input = await body(
      c,
      z.object({
        engine: z.string().min(1).max(40),
        model: z.string().trim().min(1).max(100).optional(),
        version: z.number().int().positive().optional(),
        note: z.string().max(MAX_NOTE_CHARS).optional(),
      }),
    );
    return c.json({ summary: await requestSummary(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), input) }, 202);
  });

  /** Puts one of the summaries written earlier back in use. */
  app.put("/:project/documents/:document/summary", async (c) => {
    const input = await body(c, z.object({ id: z.number().int().positive(), version: z.number().int().positive().optional() }));
    chooseSummary(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), input.version, input.id);
    return c.body(null, 204);
  });

  /** An editor's own wording, saved as a new version of the summary and put in use. */
  app.patch("/:project/documents/:document/summary", async (c) => {
    const input = await body(
      c,
      z.object({ summary: z.string().max(MAX_SUMMARY_CHARS), description: z.string().max(MAX_SUMMARY_CHARS).optional(), version: z.number().int().positive().optional() }),
    );
    return c.json({ summary: editSummary(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), input) });
  });

  /** A short-lived signed link that renders this document on the preview origin. */
  app.get("/:project/documents/:document/preview", (c) => {
    const q = query(c, z.object({ v: z.coerce.number().int().positive().optional() }));
    return c.json(
      documents.previewLink(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), q.v),
    );
  });

  // ------------------------------------------------------------------------ tags
  app.put("/:project/documents/:document/tags", async (c) => {
    const { tags } = await body(c, z.object({ tags: tagList }));
    return c.json({
      document: documents.setTags(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), tags),
    });
  });

  app.post("/:project/documents/:document/tags", async (c) => {
    const { tags } = await body(c, z.object({ tags: tagList.min(1) }));
    return c.json({
      document: documents.addTags(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), tags),
    });
  });

  app.delete("/:project/documents/:document/tags/:tag", (c) =>
    c.json({
      document: documents.removeTag(
        ctx,
        actorOf(c),
        c.req.param("project"),
        c.req.param("document"),
        c.req.param("tag"),
      ),
    }),
  );

  return app;
}
