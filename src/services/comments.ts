/**
 * Comments on documents: a flat discussion per document, each comment noting the
 * version it was written against. Anyone who can view a document can comment.
 */
import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { loadDocument } from "./documents.js";
import { projectChanged } from "./live.js";
import { notify } from "./notifications.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import { requireWritable } from "./users.js";

export const MAX_COMMENT_CHARS = 5000;

interface CommentRow {
  id: string;
  document_id: string;
  version: number | null;
  user_id: string;
  body: string;
  created_at: string;
  edited_at: string | null;
  author_name: string | null;
}

function cleanBody(body: string): string {
  const text = body.trim();
  if (!text) throw badRequest("A comment can't be empty");
  if (text.length > MAX_COMMENT_CHARS) throw badRequest(`Comments are limited to ${MAX_COMMENT_CHARS} characters`);
  return text;
}

/** Loads the document for a change to its discussion: writable actor, live document, active project. */
function loadForWrite(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  requireWritable(actor);
  const loaded = loadDocument(ctx, actor, projectSlug, slug);
  if (loaded.document.deleted_at) throw conflict("Restore this document before commenting");
  if (loaded.project.archived_at) throw conflict(`Project "${projectSlug}" is archived`);
  return loaded;
}

export function listComments(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { document, access } = loadDocument(ctx, actor, projectSlug, slug);
  return all<CommentRow>(
    ctx.db,
    `SELECT c.*, u.name AS author_name FROM comments c LEFT JOIN users u ON u.id = c.user_id
     WHERE c.document_id = ? ORDER BY c.created_at, c.id`,
    document.id,
  ).map((c) => ({
    id: c.id,
    version: c.version,
    body: c.body,
    author: { id: c.user_id, name: c.author_name ?? "Unknown user" },
    createdAt: c.created_at,
    editedAt: c.edited_at,
    canEdit: c.user_id === actor.user.id && !actor.readOnly,
    // Project owners (and admins) moderate; everyone can remove their own.
    canDelete: !actor.readOnly && (c.user_id === actor.user.id || access === "owner"),
  }));
}

export function addComment(ctx: Ctx, actor: Actor, projectSlug: string, slug: string, input: { body: string; version?: number | undefined }) {
  const { document } = loadForWrite(ctx, actor, projectSlug, slug);
  const version = input.version ?? document.latest_version;
  if (!one(ctx.db, "SELECT 1 FROM document_versions WHERE document_id = ? AND version = ?", document.id, version)) {
    throw notFound(`Version ${version}`);
  }
  const id = newId();
  const body = cleanBody(input.body);
  run(
    ctx.db,
    "INSERT INTO comments (id, document_id, version, user_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    document.id,
    version,
    actor.user.id,
    body,
    now(),
  );
  notify(ctx, actor, document, { kind: "comment", version, comment: { id, body } });
  projectChanged(ctx, document.project_id);
  return listComments(ctx, actor, projectSlug, slug).find((c) => c.id === id)!;
}

function loadComment(ctx: Ctx, documentId: string, commentId: string): CommentRow {
  const c = one<CommentRow>(ctx.db, "SELECT *, NULL AS author_name FROM comments WHERE id = ? AND document_id = ?", commentId, documentId);
  if (!c) throw notFound("Comment");
  return c;
}

export function editComment(ctx: Ctx, actor: Actor, projectSlug: string, slug: string, commentId: string, body: string) {
  const { document } = loadForWrite(ctx, actor, projectSlug, slug);
  const c = loadComment(ctx, document.id, commentId);
  if (c.user_id !== actor.user.id) throw forbidden("You can only edit your own comments");
  const text = cleanBody(body);
  run(ctx.db, "UPDATE comments SET body = ?, edited_at = ? WHERE id = ?", text, now(), c.id);
  // Someone named only now hears of it; the people already told aren't told again.
  notify(ctx, actor, document, { kind: "comment", version: c.version ?? document.latest_version, comment: { id: c.id, body: text, edited: true } });
  projectChanged(ctx, document.project_id);
  return listComments(ctx, actor, projectSlug, slug).find((x) => x.id === c.id)!;
}

export function deleteComment(ctx: Ctx, actor: Actor, projectSlug: string, slug: string, commentId: string): void {
  requireWritable(actor);
  // Deleting stays possible on archived projects and deleted documents: it only removes text.
  const { document, access } = loadDocument(ctx, actor, projectSlug, slug);
  const c = loadComment(ctx, document.id, commentId);
  const own = c.user_id === actor.user.id;
  if (!own && access !== "owner") throw forbidden("Only the author or a project owner can delete a comment");
  run(ctx.db, "DELETE FROM comments WHERE id = ?", c.id);
  projectChanged(ctx, document.project_id);
  // Moderation is worth a record; removing your own words is not.
  if (!own) audit(ctx, actor, "comment.delete", "document", document.id, { author: c.user_id, comment: c.id });
}
