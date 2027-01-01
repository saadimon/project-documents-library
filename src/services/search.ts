import { all, one, run, type Param } from "../db/query.js";
import type { DocumentType } from "../lib/document-types.js";
import { badRequest } from "../lib/errors.js";
import { formatRef, normalizeTags } from "../lib/names.js";
import type { DocumentRow } from "./documents.js";
import type { Actor, Ctx } from "./context.js";
import { draftParams, draftVisibleSql, loadProject, VISIBLE_SQL, visibleParams } from "./projects.js";
import { tagsOf } from "./tags.js";
import { embed, embeddingsEnabled, minSimilarity, vectorSearch } from "./embeddings.js";
import { indexText } from "./text.js";
import { userSummary } from "./users.js";

/**
 * Full-text search over documents. This module owns the documents_fts index: documents.ts
 * calls indexDocument/removeFromIndex on every change, and searchDocuments reads it.
 */

/**
 * (Re)indexes a document's title, description and latest content. Deleted documents are
 * dropped. reindexFile calls it again once a file's text has been read or summarized.
 */
export function indexDocument(ctx: Ctx, a: DocumentRow): void {
  removeFromIndex(ctx, a.id);
  if (a.deleted_at) return;
  const v = one<{ mime_type: string; blob_hash: string }>(
    ctx.db,
    "SELECT mime_type, blob_hash FROM document_versions WHERE document_id = ? AND version = ?",
    a.id,
    a.latest_version,
  );
  const text = v ? indexText(ctx, a.type, v.mime_type, v.blob_hash) : "";
  run(
    ctx.db,
    "INSERT INTO documents_fts (document_id, title, description, content) VALUES (?, ?, ?, ?)",
    a.id,
    a.title,
    a.description,
    text,
  );
}

/**
 * After text about a file arrives (extracted, or a generated summary): every live document
 * showing it is re-indexed for keyword search now, and for semantic search on its next pass.
 */
export function reindexFile(ctx: Ctx, blobHash: string): void {
  const docs = all<DocumentRow>(
    ctx.db,
    `SELECT d.* FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version = d.latest_version
     WHERE v.blob_hash = ? AND d.deleted_at IS NULL`,
    blobHash,
  );
  for (const d of docs) {
    indexDocument(ctx, d);
    run(ctx.db, "DELETE FROM embedding_state WHERE document_id = ?", d.id);
  }
}

export function removeFromIndex(ctx: Ctx, documentId: string): void {
  run(ctx.db, "DELETE FROM documents_fts WHERE document_id = ?", documentId);
}

export interface SearchFilters {
  q?: string | undefined;
  project?: string | undefined;
  tags?: string[] | undefined;
  type?: DocumentType | undefined;
  author?: string | undefined;
  updatedSince?: string | undefined;
  updatedBefore?: string | undefined;
  /** Only soft-deleted documents; needs `project` and editor access to it. */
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

/**
 * Visibility and filter conditions over `a` (documents) and `p` (projects). Keyword and
 * semantic search both use exactly these, so neither can surface what the other hides.
 */
function filterConditions(ctx: Ctx, actor: Actor, f: SearchFilters): { where: string[]; params: Param[] } {
  const where: string[] = [VISIBLE_SQL, draftVisibleSql("a")];
  const params: Param[] = [...visibleParams(actor), ...draftParams(actor)];

  if (f.deleted) {
    if (!f.project) throw badRequest("Listing deleted documents needs a project");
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
    where.push(`EXISTS (SELECT 1 FROM document_tags at JOIN tags t ON t.id = at.tag_id
                        WHERE at.document_id = a.id AND t.name = ?)`);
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
  return { where, params };
}

type ResultRow = DocumentRow & { project_slug: string };
type MatchKind = "keyword" | "meaning" | "both";

function toItem(ctx: Ctx, r: ResultRow, snippet: SnippetSegment[] | null, match?: MatchKind) {
  return {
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
    draft: r.draft === 1,
    ...(snippet ? { snippet } : {}),
    ...(match ? { match } : {}),
  };
}

/** Results with a text query when semantic search is on. Null if the embeddings server failed. */
async function hybridSearch(ctx: Ctx, q: string, fts: string, where: string[], params: Param[], limit: number, offset: number) {
  let query: Float32Array;
  try {
    [query] = (await embed(ctx, [q], "query")) as [Float32Array];
  } catch {
    return null; // keep search working with keywords alone
  }
  const keyword = all<{ id: string; snippet: string }>(
    ctx.db,
    `SELECT a.id, snippet(documents_fts, -1, char(57344), char(57345), '…', 16) AS snippet
     FROM documents a JOIN projects p ON p.id = a.project_id JOIN documents_fts f ON f.document_id = a.id
     WHERE ${[...where, "documents_fts MATCH ?"].join(" AND ")}
     ORDER BY bm25(documents_fts, 10.0, 4.0, 1.0), a.updated_at DESC LIMIT ?`,
    ...params,
    fts,
    FUSION_DEPTH,
  );
  const semantic = vectorSearch(ctx, query, where, params, minSimilarity(ctx), FUSION_DEPTH);

  // Reciprocal rank fusion: robust to the two scores being on unrelated scales.
  const fused = new Map<string, { score: number; snippet?: string; chunk?: string; keyword: boolean; meaning: boolean }>();
  keyword.forEach((k, rank) => fused.set(k.id, { score: 1 / (RRF_K + rank + 1), snippet: k.snippet, keyword: true, meaning: false }));
  semantic.forEach((s, rank) => {
    const hit = fused.get(s.documentId) ?? { score: 0, keyword: false, meaning: false };
    hit.score += 1 / (RRF_K + rank + 1);
    hit.meaning = true;
    hit.chunk ??= s.text;
    fused.set(s.documentId, hit);
  });
  const ranked = [...fused.entries()].sort((a, b) => b[1].score - a[1].score);
  const page = ranked.slice(offset, offset + limit);
  if (!page.length) return { items: [], nextOffset: null };
  const rows = new Map(
    all<ResultRow>(
      ctx.db,
      `SELECT a.*, p.slug AS project_slug FROM documents a JOIN projects p ON p.id = a.project_id WHERE a.id IN (${page.map(() => "?").join(", ")})`,
      ...page.map(([id]) => id),
    ).map((r) => [r.id, r]),
  );
  const items = page.map(([id, h]) =>
    toItem(
      ctx,
      rows.get(id)!,
      h.snippet ? snippetSegments(h.snippet) : h.chunk ? [{ text: excerpt(h.chunk), match: false }] : null,
      h.keyword && h.meaning ? "both" : h.keyword ? "keyword" : "meaning",
    ),
  );
  return { items, nextOffset: ranked.length > offset + limit ? offset + limit : null };
}

const STOP_WORDS = new Set(
  "a an and are as at be but by can could did do does for from had has have how i if in is it its me my of on or our should so than that the their them then there these they this to was we were what when where which who whom whose why will with would you your about into over".split(" "),
);

/** The words of a question that say what it is about, for matching any of them. */
export function questionWords(q: string): string[] {
  const words = (q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length > 2 && !STOP_WORDS.has(w));
  return [...new Set(words)].slice(0, 16);
}

/**
 * The documents most likely to answer a question, among those the person can see: any of the
 * question's words may match (a question is not a list of keywords), fused with meaning when
 * semantic search is on. `chunk` is the passage that matched by meaning, when one did.
 */
export async function documentsForQuestion(ctx: Ctx, actor: Actor, question: string, project: string | undefined, limit: number) {
  const { where, params } = filterConditions(ctx, actor, { project });
  const words = questionWords(question);
  const keyword = words.length
    ? all<{ id: string }>(
        ctx.db,
        `SELECT a.id FROM documents a JOIN projects p ON p.id = a.project_id JOIN documents_fts f ON f.document_id = a.id
         WHERE ${[...where, "documents_fts MATCH ?"].join(" AND ")} ORDER BY bm25(documents_fts, 10.0, 4.0, 1.0), a.updated_at DESC LIMIT ?`,
        ...params,
        words.map((w) => `"${w}"*`).join(" OR "),
        FUSION_DEPTH,
      )
    : [];
  let semantic: ReturnType<typeof vectorSearch> = [];
  if (embeddingsEnabled(ctx)) {
    try {
      const [query] = (await embed(ctx, [question], "query")) as [Float32Array];
      semantic = vectorSearch(ctx, query, where, params, minSimilarity(ctx), FUSION_DEPTH);
    } catch {
      // keywords alone still find something
    }
  }
  const fused = new Map<string, { score: number; chunk?: string }>();
  keyword.forEach((k, rank) => fused.set(k.id, { score: 1 / (RRF_K + rank + 1) }));
  semantic.forEach((h, rank) => {
    const hit = fused.get(h.documentId) ?? { score: 0 };
    fused.set(h.documentId, { score: hit.score + 1 / (RRF_K + rank + 1), chunk: h.text });
  });
  const top = [...fused.entries()].sort((x, y) => y[1].score - x[1].score).slice(0, limit);
  if (!top.length) return [];
  const rows = new Map(
    all<ResultRow>(
      ctx.db,
      `SELECT a.*, p.slug AS project_slug FROM documents a JOIN projects p ON p.id = a.project_id WHERE a.id IN (${top.map(() => "?").join(", ")})`,
      ...top.map(([id]) => id),
    ).map((r) => [r.id, r]),
  );
  return top.map(([id, hit]) => ({ document: rows.get(id)!, chunk: hit.chunk ?? null }));
}

/** How deep each ranking goes before fusing. */
const FUSION_DEPTH = 100;
const RRF_K = 60;

/** A chunk's body (after its title header), shortened for a result snippet. */
function excerpt(chunk: string): string {
  const body = chunk.slice(chunk.indexOf("\n\n") + 2).replace(/\s+/g, " ").trim();
  return body.length > 220 ? `${body.slice(0, 220)}…` : body;
}

export async function searchDocuments(ctx: Ctx, actor: Actor, f: SearchFilters) {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const offset = Math.max(f.offset ?? 0, 0);
  const { where, params } = filterConditions(ctx, actor, f);

  const fts = f.q ? toFtsQuery(f.q) : null;
  if (f.q && f.q.trim() && !fts) return { items: [], nextOffset: null }; // only punctuation: nothing can match
  if (fts && embeddingsEnabled(ctx) && !f.deleted) {
    const hybrid = await hybridSearch(ctx, f.q!.trim(), fts, where, params, limit, offset);
    if (hybrid) return hybrid;
  }

  let from = "documents a JOIN projects p ON p.id = a.project_id";
  let select = "a.*, p.slug AS project_slug, NULL AS snippet";
  let order = "a.updated_at DESC, a.id";
  if (fts) {
    from += " JOIN documents_fts f ON f.document_id = a.id";
    select = "a.*, p.slug AS project_slug, snippet(documents_fts, -1, char(57344), char(57345), '…', 16) AS snippet";
    where.push("documents_fts MATCH ?");
    params.push(fts);
    order = "bm25(documents_fts, 10.0, 4.0, 1.0), a.updated_at DESC";
  }

  const rows = all<ResultRow & { snippet: string | null }>(
    ctx.db,
    `SELECT ${select} FROM ${from} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...params,
    limit + 1,
    offset,
  );
  const more = rows.length > limit;
  const items = rows.slice(0, limit).map((r) => toItem(ctx, r, r.snippet ? snippetSegments(r.snippet) : null, fts ? "keyword" : undefined));
  return { items, nextOffset: more ? offset + limit : null };
}
