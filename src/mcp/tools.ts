import { z } from "zod";
import { DOCUMENT_TYPE_NAMES } from "../lib/document-types.js";
import { normalizeTag, parseRef } from "../lib/names.js";
import * as documents from "../services/documents.js";
import * as comments from "../services/comments.js";
import { textState } from "../services/extract.js";
import type { Actor, Ctx } from "../services/context.js";
import * as projects from "../services/projects.js";
import { searchDocuments } from "../services/search.js";
import { listTags } from "../services/tags.js";

/** Most characters of content get_document returns, so one call can't flood the model's context. */
const MAX_CONTENT_CHARS = 200_000;
/** Most recent comments get_document includes. */
const MAX_COMMENTS = 50;

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: false };
  run: (ctx: Ctx, actor: Actor, args: z.infer<S>) => unknown;
}

const tool = <S extends z.ZodType>(t: Tool<S>) => t as unknown as Tool;
const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const appUrl = (ctx: Ctx, project: string, slug?: string, version?: number) =>
  `${ctx.config.baseUrl}/p/${project}${slug ? `/d/${slug}${version ? `?v=${version}` : ""}` : ""}`;

const ref = z.string().describe('Document reference: "project/slug" for the latest version, or "project/slug@v3"');
const tagList = z.array(z.string()).max(50);

export const tools: Tool[] = [
  tool({
    name: "list_projects",
    title: "List projects",
    description: "List the projects you can see, with each one's slug, description, your role and document count.",
    input: z.object({ include_archived: z.boolean().optional().describe("Also list archived (read-only) projects") }),
    annotations: reads,
    run: (ctx, actor, a) =>
      ({
        projects: projects.listProjects(ctx, actor, { includeArchived: a.include_archived ?? false }).map((p) => ({
          slug: p.slug,
          name: p.name,
          description: p.description,
          visibility: p.visibility,
          access: p.access,
          archived: p.archived,
          documentCount: p.documentCount,
          url: appUrl(ctx, p.slug),
        })),
      }),
  }),

  tool({
    name: "create_project",
    title: "Create a project",
    description:
      "Create a project to file documents under. Its slug is permanent and appears in every document reference, so keep it short and descriptive.",
    input: z.object({
      name: z.string().min(1).max(100),
      slug: z.string().optional().describe("Lowercase letters, digits and hyphens. Derived from the name if omitted."),
      description: z.string().max(2000).optional(),
      visibility: z
        .enum(["private", "workspace"])
        .optional()
        .describe('"private" (members only, the default) or "workspace" (everyone can view)'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (ctx, actor, a) => {
      const p = projects.createProject(ctx, actor, a);
      return { slug: p.slug, name: p.name, visibility: p.visibility, url: appUrl(ctx, p.slug) };
    },
  }),

  tool({
    name: "save_document",
    title: "Save a document",
    description:
      "Save a document into a project. With a slug that already exists, this records a new version of it (identical content records nothing); " +
      "otherwise it creates the document. Tags given here are added to the document's existing tags.",
    input: z.object({
      project: z.string().describe("Project slug, from list_projects"),
      slug: z
        .string()
        .optional()
        .describe("Document slug. Reuse an existing one to save a new version; omit to create a new document named after the title."),
      title: z.string().max(200).optional().describe("Required when creating"),
      type: z.enum(DOCUMENT_TYPE_NAMES).optional().describe("Inferred from filename when omitted"),
      content: z.string().describe("The full document source. For binary files, base64 with encoding \"base64\"."),
      encoding: z.enum(["utf8", "base64"]).optional(),
      description: z.string().max(5000).optional(),
      tags: tagList.optional().describe('E.g. ["status:draft", "client:acme"]. Call list_tags to reuse existing ones.'),
      message: z.string().max(1000).optional().describe("What changed in this version"),
      source_url: z.url().optional().describe("Link to the conversation the document came from"),
      filename: z.string().max(255).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, actor, a) => {
      const { project, slug, source_url, ...rest } = a;
      const saved = documents.saveDocument(
        ctx,
        actor,
        project,
        { ...rest, slug, ...(source_url ? { sourceUrl: source_url } : {}) },
        slug ? "upsert" : "create",
      );
      return {
        ref: saved.ref,
        version: saved.latestVersion,
        pinnedRef: `${saved.ref}@v${saved.latestVersion}`,
        created: saved.created,
        unchanged: saved.unchanged,
        tags: saved.tags,
        url: appUrl(ctx, saved.project, saved.slug),
      };
    },
  }),

  tool({
    name: "search_documents",
    title: "Search documents",
    description:
      "Find documents across the projects you can see. Every filter is optional; with none, returns the most recently updated. " +
      "Words in the query match as prefixes against titles, descriptions and content. If the server has semantic search on, " +
      "results also include documents related by meaning that share no words with the query (marked relatedByMeaning).",
    input: z.object({
      query: z.string().max(500).optional(),
      project: z.string().optional().describe("Limit to one project slug"),
      tags: tagList.optional().describe("Documents must have all of these tags"),
      type: z.enum(DOCUMENT_TYPE_NAMES).optional(),
      limit: z.number().int().min(1).max(50).optional().describe("Default 20"),
    }),
    annotations: reads,
    run: async (ctx, actor, a) => {
      const { items, nextOffset } = await searchDocuments(ctx, actor, {
        q: a.query,
        project: a.project,
        tags: a.tags,
        type: a.type,
        limit: a.limit ?? 20,
      });
      return {
        results: items.map((i) => ({
          ref: i.ref,
          title: i.title,
          type: i.type,
          tags: i.tags,
          latestVersion: i.latestVersion,
          updatedAt: i.updatedAt,
          ...(i.description ? { description: i.description } : {}),
          ...(i.snippet ? { match: i.snippet.map((s) => (s.match ? `«${s.text}»` : s.text)).join("") } : {}),
          ...(i.match === "meaning" ? { relatedByMeaning: true } : {}),
        })),
        more: nextOffset !== null,
      };
    },
  }),

  tool({
    name: "get_document",
    title: "Read a document",
    description:
      "Read a document's metadata, content and its most recent comments (feedback from people, each noting the version it was about). Text content is returned in full up to 200,000 characters. For PDFs, Office files, images and recordings, content is the text found in them (text layer, OCR or transcript); contentSource says which.",
    input: z.object({ ref }),
    annotations: reads,
    run: (ctx, actor, a) => {
      const { project, document, version } = parseRef(a.ref);
      const detail = documents.resolveRef(ctx, actor, a.ref);
      const { blobHash, version: v } = documents.getContent(ctx, actor, project, document, version);
      const meta = {
        ref: detail.version.ref,
        title: detail.title,
        type: detail.type,
        description: detail.description,
        tags: detail.tags,
        version: v.version,
        latestVersion: detail.latestVersion,
        message: v.message,
        mimeType: v.mimeType,
        size: v.size,
        sourceUrl: detail.sourceUrl,
        url: appUrl(ctx, detail.project, detail.slug, version),
        comments: comments
          .listComments(ctx, actor, project, document)
          .slice(-MAX_COMMENTS)
          .map((c) => ({ author: c.author.name, version: c.version, body: c.body, createdAt: c.createdAt })),
      };
      const state = textState(ctx, v.mimeType, blobHash);
      let text: string;
      let source: string | undefined;
      if (state.state === "text") {
        text = ctx.blobs.head(blobHash, MAX_CONTENT_CHARS * 4).toString("utf8");
      } else if (state.state === "done") {
        text = state.text;
        source = { pdf: "pdf text layer", ocr: "OCR", office: "document text", transcript: "transcript" }[state.method] ?? state.method;
      } else {
        const why = {
          none: "This file holds no text that can be read",
          pending: "Its text is still being extracted; try again shortly",
          unavailable: "This server has no tool installed to read its text",
          failed: `Reading its text failed: ${"error" in state ? state.error : ""}`,
        }[state.state];
        return { ...meta, content: null, note: `${why}. Open the url to view the file.` };
      }
      const truncated = text.length > MAX_CONTENT_CHARS;
      return {
        ...meta,
        content: truncated ? text.slice(0, MAX_CONTENT_CHARS) : text,
        ...(source ? { contentSource: source } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    },
  }),

  tool({
    name: "tag_document",
    title: "Tag a document",
    description: "Add and/or remove tags on a document. Tags are lowercase; use key:value form such as status:final.",
    input: z.object({ ref, add: tagList.optional(), remove: tagList.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, actor, a) => {
      const { project, document } = parseRef(a.ref);
      const current = documents.getDocument(ctx, actor, project, document).tags;
      const remove = new Set((a.remove ?? []).map(normalizeTag));
      const next = [...current.filter((t) => !remove.has(t)), ...(a.add ?? [])];
      return { ref: `${project}/${document}`, tags: documents.setTags(ctx, actor, project, document, next).tags };
    },
  }),

  tool({
    name: "comment_on_document",
    title: "Comment on a document",
    description:
      "Add a comment to a document's discussion, as the signed-in user. Use it to reply to feedback or note what changed in a new version. A pinned ref (project/slug@v3) attaches the comment to that version.",
    input: z.object({ ref, body: z.string().min(1).max(comments.MAX_COMMENT_CHARS) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (ctx, actor, a) => {
      const { project, document, version } = parseRef(a.ref);
      const c = comments.addComment(ctx, actor, project, document, { body: a.body, version });
      return { ref: `${project}/${document}`, version: c.version, createdAt: c.createdAt, url: `${appUrl(ctx, project, document)}?tab=comments` };
    },
  }),

  tool({
    name: "list_tags",
    title: "List tags",
    description: "List tags in use, with how many documents you can see carry each. Reuse these instead of creating near-duplicates.",
    input: z.object({ prefix: z.string().max(64).optional().describe('E.g. "client:" to list client tags') }),
    annotations: reads,
    run: (ctx, actor, a) => ({ tags: listTags(ctx, actor, { prefix: a.prefix }) }),
  }),
];
