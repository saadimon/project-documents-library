import { all, run, type Param } from "../db/query.js";
import { isTextual, type ArtifactType } from "../lib/artifact-types.js";
import { badRequest } from "../lib/errors.js";
import { formatRef, normalizeTags } from "../lib/names.js";
import type { ArtifactRow } from "./artifacts.js";
import type { Actor, Ctx } from "./context.js";
import { loadProject, VISIBLE_SQL, visibleParams } from "./projects.js";
import { tagsOf } from "./tags.js";
import { userSummary } from "./users.js";

/**
 * Full-text search over artifacts. This module owns the artifacts_fts index: artifacts.ts
 * calls indexArtifact/removeFromIndex on every change, and searchArtifacts reads it.
 */

/** Most text indexed per artifact. */
const FTS_MAX_CHARS = 512 * 1024;

/** (Re)indexes an artifact's title, description and latest content. Deleted artifacts are dropped. */
export function indexArtifact(ctx: Ctx, a: ArtifactRow, data: Buffer | null, mimeType: string): void {
  removeFromIndex(ctx, a.id);
  if (a.deleted_at) return;
  const text = data && isTextual(mimeType) ? data.toString("utf8").slice(0, FTS_MAX_CHARS) : "";
  run(
    ctx.db,
    "INSERT INTO artifacts_fts (artifact_id, title, description, content) VALUES (?, ?, ?, ?)",
    a.id,
    a.title,
    a.description,
    text,
  );
}

export function removeFromIndex(ctx: Ctx, artifactId: string): void {
  run(ctx.db, "DELETE FROM artifacts_fts WHERE artifact_id = ?", artifactId);
}

export interface SearchFilters {
  q?: string | undefined;
  project?: string | undefined;
  tags?: string[] | undefined;
  type?: ArtifactType | undefined;
  author?: string | undefined;
  updatedSince?: string | undefined;
  updatedBefore?: string | undefined;
  /** Only soft-deleted artifacts; needs `project` and editor access to it. */
  deleted?: boolean | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

// Private-use code points mark matches inside FTS snippets: they cannot collide with
// characters that occur in real content, as "**" does in Markdown.
const MATCH_START = "\uE000";
const MATCH_END = "\uE001";

export interface SnippetSegment {
  text: string;
  match: boolean;
}

/** Splits an FTS snippet into plain and matched segments. */
export function snippetSegments(raw: string): SnippetSegment[] {
  const out: SnippetSegment[] = [];
  for (const [i, part] of raw.split(MATCH_START).entries()) {
    const [matched, rest] = i === 0 ? [null, part] : (part.split(MATCH_END, 2) as [string, string?]);
    if (matched) out.push({ text: matched, match: true });
    if (rest) out.push({ text: rest, match: false });
  }
  return out;
}

/** Turns free text into a safe FTS5 query: every word must match, as a prefix. */
export function toFtsQuery(q: string): string | null {
  const words = q.match(/[\p{L}\p{N}_]+/gu);
  if (!words) return null;
  return words.map((w) => `"${w}"*`).join(" ");
}

export function searchArtifacts(ctx: Ctx, actor: Actor, f: SearchFilters) {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const offset = Math.max(f.offset ?? 0, 0);
  const where: string[] = [VISIBLE_SQL];
  const params: Param[] = [...visibleParams(actor)];

  if (f.deleted) {
    if (!f.project) throw badRequest("Listing deleted artifacts needs a project");
    loadProject(ctx, actor, f.project, "editor");
    where.push("a.deleted_at IS NOT NULL");
  } else {
    where.push("a.deleted_at IS NULL");
  }
  if (f.project) {
    loadProject(ctx, actor, f.project); // 404 for unknown or invisible projects
    where.push("p.slug = ?");
    params.push(f.project);
  } else {
    where.push("p.archived_at IS NULL");
  }
  for (const tag of f.tags ? normalizeTags(f.tags) : []) {
    where.push(`EXISTS (SELECT 1 FROM artifact_tags at JOIN tags t ON t.id = at.tag_id
                        WHERE at.artifact_id = a.id AND t.name = ?)`);
    params.push(tag);
  }
  if (f.type) {
    where.push("a.type = ?");
    params.push(f.type);
  }
  if (f.author) {
    where.push("a.created_by IN (SELECT id FROM users WHERE id = ? OR email = ?)");
    params.push(f.author, f.author);
  }
  if (f.updatedSince) {
    where.push("a.updated_at >= ?");
    params.push(f.updatedSince);
  }
  if (f.updatedBefore) {
    where.push("a.updated_at < ?");
    params.push(f.updatedBefore);
  }

  const fts = f.q ? toFtsQuery(f.q) : null;
  let from = "artifacts a JOIN projects p ON p.id = a.project_id";
  let select = "a.*, p.slug AS project_slug, NULL AS snippet";
  let order = "a.updated_at DESC, a.id";
  if (fts) {
    from += " JOIN artifacts_fts f ON f.artifact_id = a.id";
    select = "a.*, p.slug AS project_slug, snippet(artifacts_fts, -1, char(57344), char(57345), '…', 16) AS snippet";
    where.push("artifacts_fts MATCH ?");
    params.push(fts);
    order = "bm25(artifacts_fts, 10.0, 4.0, 1.0), a.updated_at DESC";
  } else if (f.q && f.q.trim()) {
    // Only punctuation was given: nothing can match.
    return { items: [], nextOffset: null };
  }

  const rows = all<ArtifactRow & { project_slug: string; snippet: string | null }>(
    ctx.db,
    `SELECT ${select} FROM ${from} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...params,
    limit + 1,
    offset,
  );
  const more = rows.length > limit;
  const items = rows.slice(0, limit).map((r) => ({
    id: r.id,
    ref: formatRef(r.project_slug, r.slug),
    project: r.project_slug,
    slug: r.slug,
    title: r.title,
    type: r.type,
    description: r.description,
    tags: tagsOf(ctx, r.id),
    latestVersion: r.latest_version,
    createdBy: userSummary(ctx, r.created_by),
    updatedAt: r.updated_at,
    deleted: r.deleted_at !== null,
    ...(r.snippet ? { snippet: snippetSegments(r.snippet) } : {}),
  }));
  return { items, nextOffset: more ? offset + limit : null };
}
