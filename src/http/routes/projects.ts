import { Hono } from "hono";
import { z } from "zod";
import { ARTIFACT_TYPE_NAMES } from "../../lib/artifact-types.js";
import { badRequest } from "../../lib/errors.js";
import * as artifacts from "../../services/artifacts.js";
import { searchArtifacts, type SearchFilters } from "../../services/search.js";
import type { Ctx } from "../../services/context.js";
import * as projects from "../../services/projects.js";
import { actorOf, type Env } from "../env.js";
import { body, query } from "../validate.js";

const visibility = z.enum(["private", "workspace"]);
const artifactType = z.enum(ARTIFACT_TYPE_NAMES);
const tagList = z.array(z.string().max(64)).max(50);
const sourceUrl = z.url().max(2048).nullable();

const saveSchema = z.object({
  slug: z.string().optional(),
  title: z.string().max(200).optional(),
  type: artifactType.optional(),
  description: z.string().max(5000).optional(),
  sourceUrl: sourceUrl.optional(),
  tags: tagList.optional(),
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  mimeType: z
    .string()
    .regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i, "must be a MIME type like text/html")
    .optional(),
  filename: z.string().max(255).optional(),
  message: z.string().max(1000).optional(),
});

/** Query filters shared by artifact listing and workspace search. */
export const searchQuery = z.object({
  q: z.string().max(500).optional(),
  project: z.string().optional(),
  tag: z.union([z.string(), z.array(z.string())]).optional(),
  type: artifactType.optional(),
  author: z.string().optional(),
  updatedSince: z.iso.datetime({ offset: true }).optional(),
  updatedBefore: z.iso.datetime({ offset: true }).optional(),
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
        slug: z.never({ error: "Project slugs cannot be changed: artifact references depend on them" }).optional(),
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

  // ------------------------------------------------------------------- artifacts
  app.get("/:project/artifacts", (c) => {
    const q = query(c, searchQuery.omit({ project: true }));
    return c.json(
      searchArtifacts(ctx, actorOf(c), { ...toFilters(q), project: c.req.param("project") }),
    );
  });

  /** Create a new artifact. The slug is derived from the title unless given. */
  app.post("/:project/artifacts", async (c) => {
    const input = await body(c, saveSchema);
    const saved = artifacts.saveArtifact(ctx, actorOf(c), c.req.param("project"), input, "create");
    return c.json({ artifact: saved }, 201);
  });

  /** Create the artifact at this slug, or add a new version if it exists. */
  app.put("/:project/artifacts/:artifact", async (c) => {
    const input = await body(c, saveSchema.omit({ slug: true }));
    const saved = artifacts.saveArtifact(
      ctx,
      actorOf(c),
      c.req.param("project"),
      { ...input, slug: c.req.param("artifact") },
      "upsert",
    );
    return c.json({ artifact: saved }, saved.created ? 201 : 200);
  });

  app.get("/:project/artifacts/:artifact", (c) =>
    c.json({
      artifact: artifacts.getArtifact(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact")),
    }),
  );

  app.patch("/:project/artifacts/:artifact", async (c) => {
    const patch = await body(
      c,
      z.object({
        title: z.string().trim().min(1).max(200).optional(),
        type: artifactType.optional(),
        description: z.string().max(5000).optional(),
        sourceUrl: sourceUrl.optional(),
      }),
    );
    return c.json({
      artifact: artifacts.updateArtifact(
        ctx,
        actorOf(c),
        c.req.param("project"),
        c.req.param("artifact"),
        patch,
      ),
    });
  });

  app.delete("/:project/artifacts/:artifact", (c) => {
    artifacts.deleteArtifact(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact"));
    return c.body(null, 204);
  });

  app.post("/:project/artifacts/:artifact/restore", (c) =>
    c.json({
      artifact: artifacts.restoreArtifact(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact")),
    }),
  );

  app.get("/:project/artifacts/:artifact/versions", (c) =>
    c.json({
      versions: artifacts.listVersions(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact")),
    }),
  );

  /**
   * Raw content of the latest version, or of ?v=N. Artifacts are untrusted (HTML and SVG
   * can carry script), so responses are sandboxed by CSP, never MIME-sniffed, and
   * anything that could execute is served as a download, not rendered on our origin.
   */
  app.get("/:project/artifacts/:artifact/content", (c) => {
    const q = query(c, z.object({ v: z.coerce.number().int().positive().optional() }));
    const { data, version, artifact } = artifacts.getContent(
      ctx,
      actorOf(c),
      c.req.param("project"),
      c.req.param("artifact"),
      q.v,
    );
    const etag = `"${version.sha256}"`;
    const headers: Record<string, string> = {
      "Content-Type": version.mimeType.startsWith("text/") ? `${version.mimeType}; charset=utf-8` : version.mimeType,
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": contentDisposition(
        INLINE_SAFE.has(version.mimeType) ? "inline" : "attachment",
        version.filename ?? artifact.slug,
      ),
      "X-Artifact-Version": String(version.version),
      ETag: etag,
      "Cache-Control": q.v ? "private, max-age=31536000, immutable" : "private, no-cache",
    };
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, headers);
    return c.body(new Uint8Array(data), 200, headers);
  });

  /** A short-lived signed link that renders this artifact on the preview origin. */
  app.get("/:project/artifacts/:artifact/preview", (c) => {
    const q = query(c, z.object({ v: z.coerce.number().int().positive().optional() }));
    return c.json(
      artifacts.previewLink(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact"), q.v),
    );
  });

  // ------------------------------------------------------------------------ tags
  app.put("/:project/artifacts/:artifact/tags", async (c) => {
    const { tags } = await body(c, z.object({ tags: tagList }));
    return c.json({
      artifact: artifacts.setTags(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact"), tags),
    });
  });

  app.post("/:project/artifacts/:artifact/tags", async (c) => {
    const { tags } = await body(c, z.object({ tags: tagList.min(1) }));
    return c.json({
      artifact: artifacts.addTags(ctx, actorOf(c), c.req.param("project"), c.req.param("artifact"), tags),
    });
  });

  app.delete("/:project/artifacts/:artifact/tags/:tag", (c) =>
    c.json({
      artifact: artifacts.removeTag(
        ctx,
        actorOf(c),
        c.req.param("project"),
        c.req.param("artifact"),
        c.req.param("tag"),
      ),
    }),
  );

  return app;
}
