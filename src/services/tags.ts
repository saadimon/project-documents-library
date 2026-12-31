import { now, transaction } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { notFound } from "../lib/errors.js";
import { normalizeTag, normalizeTags } from "../lib/names.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import { VISIBLE_SQL, draftParams, draftVisibleSql, visibleParams } from "./projects.js";
import { requireAdmin, requireWritable } from "./users.js";

function tagId(ctx: Ctx, name: string): string {
  const existing = one<{ id: string }>(ctx.db, "SELECT id FROM tags WHERE name = ?", name);
  if (existing) return existing.id;
  const id = newId();
  run(ctx.db, "INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)", id, name, now());
  return id;
}

export function tagsOf(ctx: Ctx, documentId: string): string[] {
  return all<{ name: string }>(
    ctx.db,
    `SELECT t.name FROM document_tags at JOIN tags t ON t.id = at.tag_id
     WHERE at.document_id = ? ORDER BY t.name`,
    documentId,
  ).map((r) => r.name);
}

/** Adds tags to a document. Callers must already have checked edit access. */
export function addTagsTo(ctx: Ctx, documentId: string, raw: string[]): void {
  transaction(ctx.db, () => {
    for (const name of normalizeTags(raw)) {
      run(
        ctx.db,
        "INSERT OR IGNORE INTO document_tags (document_id, tag_id) VALUES (?, ?)",
        documentId,
        tagId(ctx, name),
      );
    }
  });
}

/** Replaces a document's tags. Callers must already have checked edit access. */
export function setTagsOf(ctx: Ctx, documentId: string, raw: string[]): void {
  const names = normalizeTags(raw);
  transaction(ctx.db, () => {
    run(ctx.db, "DELETE FROM document_tags WHERE document_id = ?", documentId);
    addTagsTo(ctx, documentId, names);
  });
}

export function removeTagFrom(ctx: Ctx, documentId: string, raw: string): boolean {
  const { changes } = run(
    ctx.db,
    `DELETE FROM document_tags WHERE document_id = ?
       AND tag_id = (SELECT id FROM tags WHERE name = ?)`,
    documentId,
    normalizeTag(raw),
  );
  return changes > 0;
}

/** Tags in use on documents the actor can see, with how many such documents carry each. */
export function listTags(ctx: Ctx, actor: Actor, opts: { prefix?: string | undefined } = {}) {
  return all<{ name: string; count: number }>(
    ctx.db,
    `SELECT t.name, COUNT(*) AS count
     FROM tags t
     JOIN document_tags at ON at.tag_id = t.id
     JOIN documents a ON a.id = at.document_id AND a.deleted_at IS NULL
     JOIN projects p ON p.id = a.project_id
     WHERE ${VISIBLE_SQL} AND ${draftVisibleSql("a")} AND (? IS NULL OR t.name LIKE ? ESCAPE '\\')
     GROUP BY t.id ORDER BY count DESC, t.name`,
    ...visibleParams(actor),
    ...draftParams(actor),
    opts.prefix ?? null,
    opts.prefix ? `${opts.prefix.replace(/[\\%_]/g, "\\$&")}%` : null,
  );
}

/** Renames a tag everywhere. If the new name already exists, the two tags are merged. */
export function renameTag(ctx: Ctx, actor: Actor, from: string, to: string) {
  requireAdmin(actor);
  requireWritable(actor);
  const fromName = normalizeTag(from);
  const toName = normalizeTag(to);
  return transaction(ctx.db, () => {
    const source = one<{ id: string }>(ctx.db, "SELECT id FROM tags WHERE name = ?", fromName);
    if (!source) throw notFound("Tag");
    if (fromName === toName) return { name: toName, merged: false };
    const target = one<{ id: string }>(ctx.db, "SELECT id FROM tags WHERE name = ?", toName);
    if (target) {
      run(
        ctx.db,
        `INSERT OR IGNORE INTO document_tags (document_id, tag_id)
         SELECT document_id, ? FROM document_tags WHERE tag_id = ?`,
        target.id,
        source.id,
      );
      run(ctx.db, "DELETE FROM tags WHERE id = ?", source.id);
    } else {
      run(ctx.db, "UPDATE tags SET name = ? WHERE id = ?", toName, source.id);
    }
    audit(ctx, actor, "tag.rename", "tag", source.id, { from: fromName, to: toName, merged: !!target });
    return { name: toName, merged: !!target };
  });
}

export function deleteTag(ctx: Ctx, actor: Actor, name: string): void {
  requireAdmin(actor);
  requireWritable(actor);
  const tag = one<{ id: string }>(ctx.db, "SELECT id FROM tags WHERE name = ?", normalizeTag(name));
  if (!tag) throw notFound("Tag");
  run(ctx.db, "DELETE FROM tags WHERE id = ?", tag.id);
  audit(ctx, actor, "tag.delete", "tag", tag.id, { name });
}
