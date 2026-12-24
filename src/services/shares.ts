/**
 * Share links: read-only access to one document for people without an account.
 * Shared pages are served by the preview server, on the preview origin, because
 * they render untrusted document content (CLAUDE.md rule 7).
 */
import { randomBytes } from "node:crypto";
import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import type { DocumentType } from "../lib/document-types.js";
import { newId } from "../lib/crypto.js";
import { badRequest, notFound } from "../lib/errors.js";
import { formatRef } from "../lib/names.js";
import { loadDocument, type VersionRow } from "./documents.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import { userSummary } from "./users.js";

interface ShareRow {
  id: string;
  document_id: string;
  token: string;
  version: number | null;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  view_count: number;
  last_viewed_at: string | null;
}

const shareUrl = (ctx: Ctx, token: string) => `${ctx.config.previewUrl}/s/${token}`;

function publicShare(ctx: Ctx, s: ShareRow) {
  return {
    id: s.id,
    url: shareUrl(ctx, s.token),
    version: s.version,
    createdBy: userSummary(ctx, s.created_by),
    createdAt: s.created_at,
    expiresAt: s.expires_at,
    expired: s.expires_at !== null && Date.parse(s.expires_at) < Date.now(),
    viewCount: s.view_count,
    lastViewedAt: s.last_viewed_at,
  };
}

/** Sharing publishes content outside the workspace, so it takes editor access. */
export function createShare(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  opts: { version: number | null; expiresInDays: number | null },
) {
  const { project, document } = loadDocument(ctx, actor, projectSlug, slug, "editor");
  if (document.deleted_at) throw badRequest("Restore this document before sharing it");
  if (opts.version !== null) {
    const exists = one(ctx.db, "SELECT 1 FROM document_versions WHERE document_id = ? AND version = ?", document.id, opts.version);
    if (!exists) throw notFound(`Version ${opts.version}`);
  }
  const row: ShareRow = {
    id: newId(),
    document_id: document.id,
    token: randomBytes(24).toString("base64url"),
    version: opts.version,
    created_by: actor.user.id,
    created_at: now(),
    expires_at: opts.expiresInDays ? new Date(Date.now() + opts.expiresInDays * 86_400_000).toISOString() : null,
    revoked_at: null,
    view_count: 0,
    last_viewed_at: null,
  };
  run(
    ctx.db,
    `INSERT INTO share_links (id, document_id, token, version, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.document_id,
    row.token,
    row.version,
    row.created_by,
    row.created_at,
    row.expires_at,
  );
  audit(ctx, actor, "share.create", "document", document.id, {
    ref: formatRef(project.slug, document.slug, opts.version ?? undefined),
    expiresAt: row.expires_at,
  });
  return publicShare(ctx, row);
}

export function listShares(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { document } = loadDocument(ctx, actor, projectSlug, slug, "editor");
  return all<ShareRow>(
    ctx.db,
    "SELECT * FROM share_links WHERE document_id = ? AND revoked_at IS NULL ORDER BY created_at DESC",
    document.id,
  ).map((s) => publicShare(ctx, s));
}

export function revokeShare(ctx: Ctx, actor: Actor, projectSlug: string, slug: string, shareId: string): void {
  const { document } = loadDocument(ctx, actor, projectSlug, slug, "editor");
  const { changes } = run(
    ctx.db,
    "UPDATE share_links SET revoked_at = ? WHERE id = ? AND document_id = ? AND revoked_at IS NULL",
    now(),
    shareId,
    document.id,
  );
  if (!changes) throw notFound("Share link");
  audit(ctx, actor, "share.revoke", "document", document.id, { share: shareId });
}

/**
 * For the preview server: what a share token shows right now, or null. Unknown,
 * revoked, expired and deleted all look the same from outside.
 */
export function resolveShare(ctx: Ctx, token: string, opts: { countView: boolean }) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const share = one<ShareRow & { type: DocumentType; title: string; description: string; latest_version: number; deleted_at: string | null }>(
    ctx.db,
    `SELECT s.*, a.type, a.title, a.description, a.latest_version, a.deleted_at
     FROM share_links s JOIN documents a ON a.id = s.document_id WHERE s.token = ?`,
    token,
  );
  if (!share || share.revoked_at || share.deleted_at) return null;
  if (share.expires_at && Date.parse(share.expires_at) < Date.now()) return null;
  const version = one<VersionRow>(
    ctx.db,
    "SELECT * FROM document_versions WHERE document_id = ? AND version = ?",
    share.document_id,
    share.version ?? share.latest_version,
  );
  if (!version) return null;
  if (opts.countView) {
    run(ctx.db, "UPDATE share_links SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?", now(), share.id);
  }
  return { title: share.title, description: share.description, type: share.type, version, pinned: share.version !== null };
}
