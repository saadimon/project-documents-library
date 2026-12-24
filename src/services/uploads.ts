import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { badRequest, notFound } from "../lib/errors.js";
import type { Actor, Ctx } from "./context.js";
import { requireWritable } from "./users.js";

/**
 * Large files (recordings, scans, decks) arrive as a streamed upload first, then a normal
 * JSON save names the upload instead of carrying the bytes. Only the uploader can use an
 * upload, once; unused ones expire, and storage cleanup removes their blobs.
 */
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export async function createUpload(ctx: Ctx, actor: Actor, body: AsyncIterable<Uint8Array> | null) {
  requireWritable(actor);
  if (!body) throw badRequest("Send the file as the request body");
  const { hash, size } = await ctx.blobs.putStream(body, ctx.config.maxDocumentBytes);
  if (size === 0) throw badRequest("The file is empty");
  const id = newId();
  run(
    ctx.db,
    "INSERT INTO uploads (id, user_id, blob_hash, size, created_at) VALUES (?, ?, ?, ?, ?)",
    id,
    actor.user.id,
    hash,
    size,
    now(),
  );
  return { upload: id, size, sha256: hash };
}

/** An upload of the actor's that hasn't expired. Someone else's looks the same as a missing one. */
export function findUpload(ctx: Ctx, actor: Actor, id: string): { blob_hash: string; size: number } {
  const row = one<{ blob_hash: string; size: number; created_at: string }>(
    ctx.db,
    "SELECT blob_hash, size, created_at FROM uploads WHERE id = ? AND user_id = ?",
    id,
    actor.user.id,
  );
  if (!row || Date.parse(row.created_at) < Date.now() - UPLOAD_TTL_MS) throw notFound("Upload");
  return row;
}

/** Takes an upload for a save. Call inside the save's transaction, so a failed save keeps it. */
export function claimUpload(ctx: Ctx, actor: Actor, id: string): { blob_hash: string; size: number } {
  const row = findUpload(ctx, actor, id);
  run(ctx.db, "DELETE FROM uploads WHERE id = ?", id);
  return row;
}

/** Blobs that unclaimed, unexpired uploads hold, so storage cleanup keeps them. */
export function pendingUploadHashes(ctx: Ctx): string[] {
  const since = new Date(Date.now() - UPLOAD_TTL_MS).toISOString();
  return all<{ blob_hash: string }>(ctx.db, "SELECT DISTINCT blob_hash FROM uploads WHERE created_at >= ?", since).map((r) => r.blob_hash);
}

export function purgeExpiredUploads(ctx: Ctx): number {
  return run(ctx.db, "DELETE FROM uploads WHERE created_at < ?", new Date(Date.now() - UPLOAD_TTL_MS).toISOString()).changes;
}
