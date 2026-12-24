import { z } from "zod";
import { ARTIFACT_TYPE_NAMES, isTextual } from "../lib/artifact-types.js";
import { normalizeTag, parseRef } from "../lib/names.js";
import * as artifacts from "../services/artifacts.js";
import * as comments from "../services/comments.js";
import type { Actor, Ctx } from "../services/context.js";
import * as projects from "../services/projects.js";
import { searchArtifacts } from "../services/search.js";
import { listTags } from "../services/tags.js";

/** Most characters of content get_artifact returns, so one call can't flood the model's context. */
const MAX_CONTENT_CHARS = 200_000;
/** Most recent comments get_artifact includes. */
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
  `${ctx.config.baseUrl}/p/${project}${slug ? `/a/${slug}${version ? `?v=${version}` : ""}` : ""}`;

const ref = z.string().describe('Artifact reference: "project/slug" for the latest version, or "project/slug@v3"');
const tagList = z.array(z.string()).max(50);

export const tools: Tool[] = [
  tool({
    name: "list_projects",
    title: "List projects",
    description: "List the projects you can see, with each one's slug, description, your role and artifact count.",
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
          artifactCount: p.artifactCount,
          url: appUrl(ctx, p.slug),
        })),
      }),
  }),

  tool({
    name: "create_project",
    title: "Create a project",
    description:
      "Create a project to file artifacts under. Its slug is permanent and appears in every artifact reference, so keep it short and descriptive.",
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
    name: "save_artifact",
    title: "Save an artifact",
    description:
      "Save an artifact into a project. With a slug that already exists, this records a new version of it (identical content records nothing); " +
      "otherwise it creates the artifact. Tags given here are added to the artifact's existing tags.",
    input: z.object({
      project: z.string().describe("Project slug, from list_projects"),
      slug: z
        .string()
        .optional()
        .describe("Artifact slug. Reuse an existing one to save a new version; omit to create a new artifact named after the title."),
      title: z.string().max(200).optional().describe("Required when creating"),
      type: z.enum(ARTIFACT_TYPE_NAMES).optional().describe("Inferred from filename when omitted"),
      content: z.string().describe("The full artifact source. For binary files, base64 with encoding \"base64\"."),
      encoding: z.enum(["utf8", "base64"]).optional(),
      description: z.string().max(5000).optional(),
      tags: tagList.optional().describe('E.g. ["status:draft", "client:acme"]. Call list_tags to reuse existing ones.'),
      message: z.string().max(1000).optional().describe("What changed in this version"),
      source_url: z.url().optional().describe("Link to the conversation the artifact came from"),
      filename: z.string().max(255).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, actor, a) => {
      const { project, slug, source_url, ...rest } = a;
      const saved = artifacts.saveArtifact(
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
    name: "search_artifacts",
    title: "Search artifacts",
    description:
      "Find artifacts across the projects you can see. Every filter is optional; with none, returns the most recently updated. " +
      "Words in the query match as prefixes against titles, descriptions and content. If the server has semantic search on, " +
      "results also include artifacts related by meaning that share no words with the query (marked relatedByMeaning).",
    input: z.object({
      query: z.string().max(500).optional(),
      project: z.string().optional().describe("Limit to one project slug"),
      tags: tagList.optional().describe("Artifacts must have all of these tags"),
      type: z.enum(ARTIFACT_TYPE_NAMES).optional(),
      limit: z.number().int().min(1).max(50).optional().describe("Default 20"),
    }),
    annotations: reads,
    run: async (ctx, actor, a) => {
      const { items, nextOffset } = await searchArtifacts(ctx, actor, {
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
    name: "get_artifact",
    title: "Read an artifact",
    description:
      "Read an artifact's metadata, content and its most recent comments (feedback from people, each noting the version it was about). Text content is returned in full up to 200,000 characters.",
    input: z.object({ ref }),
    annotations: reads,
    run: (ctx, actor, a) => {
      const { project, artifact, version } = parseRef(a.ref);
      const detail = artifacts.resolveRef(ctx, actor, a.ref);
      const { data, version: v } = artifacts.getContent(ctx, actor, project, artifact, version);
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
          .listComments(ctx, actor, project, artifact)
          .slice(-MAX_COMMENTS)
          .map((c) => ({ author: c.author.name, version: c.version, body: c.body, createdAt: c.createdAt })),
      };
      if (!isTextual(v.mimeType)) return { ...meta, content: null, note: "Binary content is not returned; open the url to view it." };
      const text = data.toString("utf8");
      return text.length > MAX_CONTENT_CHARS
        ? { ...meta, content: text.slice(0, MAX_CONTENT_CHARS), truncated: true }
        : { ...meta, content: text };
    },
  }),

  tool({
    name: "tag_artifact",
    title: "Tag an artifact",
    description: "Add and/or remove tags on an artifact. Tags are lowercase; use key:value form such as status:final.",
    input: z.object({ ref, add: tagList.optional(), remove: tagList.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (ctx, actor, a) => {
      const { project, artifact } = parseRef(a.ref);
      const current = artifacts.getArtifact(ctx, actor, project, artifact).tags;
      const remove = new Set((a.remove ?? []).map(normalizeTag));
      const next = [...current.filter((t) => !remove.has(t)), ...(a.add ?? [])];
      return { ref: `${project}/${artifact}`, tags: artifacts.setTags(ctx, actor, project, artifact, next).tags };
    },
  }),

  tool({
    name: "comment_on_artifact",
    title: "Comment on an artifact",
    description:
      "Add a comment to an artifact's discussion, as the signed-in user. Use it to reply to feedback or note what changed in a new version. A pinned ref (project/slug@v3) attaches the comment to that version.",
    input: z.object({ ref, body: z.string().min(1).max(comments.MAX_COMMENT_CHARS) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (ctx, actor, a) => {
      const { project, artifact, version } = parseRef(a.ref);
      const c = comments.addComment(ctx, actor, project, artifact, { body: a.body, version });
      return { ref: `${project}/${artifact}`, version: c.version, createdAt: c.createdAt, url: `${appUrl(ctx, project, artifact)}?tab=comments` };
    },
  }),

  tool({
    name: "list_tags",
    title: "List tags",
    description: "List tags in use, with how many artifacts you can see carry each. Reuse these instead of creating near-duplicates.",
    input: z.object({ prefix: z.string().max(64).optional().describe('E.g. "client:" to list client tags') }),
    annotations: reads,
    run: (ctx, actor, a) => ({ tags: listTags(ctx, actor, { prefix: a.prefix }) }),
  }),
];
