/**
 * Comments on artifacts: a flat discussion per artifact, each comment noting the
 * version it was written against. Anyone who can view an artifact can comment.
 */
import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { loadArtifact } from "./artifacts.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import { requireWritable } from "./users.js";

export const MAX_COMMENT_CHARS = 5000;

interface CommentRow {
  id: string;
  artifact_id: string;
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

/** Loads the artifact for a change to its discussion: writable actor, live artifact, active project. */
function loadForWrite(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  requireWritable(actor);
  const loaded = loadArtifact(ctx, actor, projectSlug, slug);
  if (loaded.artifact.deleted_at) throw conflict("Restore this artifact before commenting");
  if (loaded.project.archived_at) throw conflict(`Project "${projectSlug}" is archived`);
  return loaded;
}

export function listComments(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { artifact, access } = loadArtifact(ctx, actor, projectSlug, slug);
  return all<CommentRow>(
    ctx.db,
    `SELECT c.*, u.name AS author_name FROM comments c LEFT JOIN users u ON u.id = c.user_id
     WHERE c.artifact_id = ? ORDER BY c.created_at, c.id`,
    artifact.id,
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
  const { artifact } = loadForWrite(ctx, actor, projectSlug, slug);
  const version = input.version ?? artifact.latest_version;
  if (!one(ctx.db, "SELECT 1 FROM artifact_versions WHERE artifact_id = ? AND version = ?", artifact.id, version)) {
    throw notFound(`Version ${version}`);
  }
  const id = newId();
  run(
    ctx.db,
    "INSERT INTO comments (id, artifact_id, version, user_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    artifact.id,
    version,
    actor.user.id,
    cleanBody(input.body),
    now(),
  );
  return listComments(ctx, actor, projectSlug, slug).find((c) => c.id === id)!;
}

function loadComment(ctx: Ctx, artifactId: string, commentId: string): CommentRow {
  const c = one<CommentRow>(ctx.db, "SELECT *, NULL AS author_name FROM comments WHERE id = ? AND artifact_id = ?", commentId, artifactId);
  if (!c) throw notFound("Comment");
  return c;
}

export function editComment(ctx: Ctx, actor: Actor, projectSlug: string, slug: string, commentId: string, body: string) {
  const { artifact } = loadForWrite(ctx, actor, projectSlug, slug);
  const c = loadComment(ctx, artifact.id, commentId);
  if (c.user_id !== actor.user.id) throw forbidden("You can only edit your own comments");
  run(ctx.db, "UPDATE comments SET body = ?, edited_at = ? WHERE id = ?", cleanBody(body), now(), c.id);
  return listComments(ctx, actor, projectSlug, slug).find((x) => x.id === c.id)!;
}

export function deleteComment(ctx: Ctx, actor: Actor, projectSlug: string, slug: string, commentId: string): void {
  requireWritable(actor);
  // Deleting stays possible on archived projects and deleted artifacts: it only removes text.
  const { artifact, access } = loadArtifact(ctx, actor, projectSlug, slug);
  const c = loadComment(ctx, artifact.id, commentId);
  const own = c.user_id === actor.user.id;
  if (!own && access !== "owner") throw forbidden("Only the author or a project owner can delete a comment");
  run(ctx.db, "DELETE FROM comments WHERE id = ?", c.id);
  // Moderation is worth a record; removing your own words is not.
  if (!own) audit(ctx, actor, "comment.delete", "artifact", artifact.id, { author: c.user_id, comment: c.id });
}
