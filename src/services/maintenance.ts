import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { DB_FILE } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { conflict } from "../lib/errors.js";
import { tarGz, type TarEntry } from "../lib/tar.js";
import { audit } from "./audit.js";
import { embeddingStatus } from "./embeddings.js";
import { extractionStatus } from "./extract.js";
import { summaryStatus } from "./summaries.js";
import { pendingUploadHashes } from "./uploads.js";
import type { Actor, Ctx } from "./context.js";
import { requireAdmin, requireWritable } from "./users.js";

const APP_VERSION = (
  JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;

/** Temp files older than this were left by a crashed write, never by one in flight. */
const STALE_TMP_MS = 60 * 60 * 1000;

/**
 * A backup streams blobs listed in its snapshot, so cleanup must not delete them meanwhile.
 * One process (CLAUDE.md rule 1) makes an in-memory counter enough.
 */
let backupsRunning = 0;

function versionHashes(db: DatabaseSync): Set<string> {
  return new Set(all<{ blob_hash: string }>(db, "SELECT DISTINCT blob_hash FROM document_versions").map((r) => r.blob_hash));
}

/** Blobs a version points at, plus those of uploads still waiting for their save. */
function referencedHashes(ctx: Ctx): Set<string> {
  const hashes = versionHashes(ctx.db);
  for (const h of pendingUploadHashes(ctx)) hashes.add(h);
  return hashes;
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Blobs no version points at: left behind when a project is deleted, or by an upload never saved. */
function unreferencedBlobs(ctx: Ctx) {
  const referenced = referencedHashes(ctx);
  let count = 0;
  let bytes = 0;
  const orphans: { hash: string; size: number }[] = [];
  for (const blob of ctx.blobs.list()) {
    count++;
    bytes += blob.size;
    if (!referenced.has(blob.hash)) orphans.push(blob);
  }
  return { count, bytes, orphans };
}

/** Versions, counts and disk use, for the admin System screen. */
export function systemReport(ctx: Ctx, actor: Actor) {
  requireAdmin(actor);
  const dbFile = path.join(ctx.config.dataDir, DB_FILE);
  const blobs = unreferencedBlobs(ctx);
  const count = (table: string) => one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM ${table}`)!.n;
  return {
    app: {
      version: APP_VERSION,
      node: process.version,
      sqlite: one<{ v: string }>(ctx.db, "SELECT sqlite_version() AS v")!.v,
      schemaVersion: one<{ user_version: number }>(ctx.db, "PRAGMA user_version")!.user_version,
      uptimeSeconds: Math.round(process.uptime()),
      dataDir: ctx.config.dataDir,
    },
    counts: {
      users: count("users"),
      projects: count("projects"),
      documents: count("documents"),
      versions: count("document_versions"),
    },
    semanticSearch: embeddingStatus(ctx),
    textExtraction: extractionStatus(ctx),
    summaries: summaryStatus(ctx),
    storage: {
      databaseBytes: fileSize(dbFile) + fileSize(`${dbFile}-wal`),
      blobCount: blobs.count,
      blobBytes: blobs.bytes,
      unreferencedCount: blobs.orphans.length,
      unreferencedBytes: blobs.orphans.reduce((n, b) => n + b.size, 0),
    },
  };
}

/**
 * Deletes blobs that no version references. Versions are never touched
 * (CLAUDE.md rule 6), so every reference keeps resolving.
 */
export function cleanupStorage(ctx: Ctx, actor: Actor, opts: { dryRun: boolean }) {
  requireAdmin(actor);
  requireWritable(actor);
  if (backupsRunning > 0 && !opts.dryRun) throw conflict("A backup is running; try again when it finishes");
  // Saves write their blob and its version row in one synchronous call, and uploads record
  // their row as soon as the file lands (no await between), so no blob is caught between.
  const { orphans } = unreferencedBlobs(ctx);
  const bytes = orphans.reduce((n, b) => n + b.size, 0);
  let tmpFiles = 0;
  if (!opts.dryRun) {
    for (const b of orphans) {
      ctx.blobs.delete(b.hash);
      run(ctx.db, "DELETE FROM extracted_text WHERE blob_hash = ?", b.hash);
      run(ctx.db, "DELETE FROM summaries WHERE blob_hash = ?", b.hash);
      run(ctx.db, "DELETE FROM summary_versions WHERE blob_hash = ?", b.hash);
    }
    tmpFiles = ctx.blobs.sweepTmp(STALE_TMP_MS);
    audit(ctx, actor, "storage.cleanup", "system", null, { blobs: orphans.length, bytes, tmpFiles });
  }
  return { dryRun: opts.dryRun, blobs: orphans.length, bytes, tmpFiles };
}

/**
 * Streams a .tar.gz of everything needed to restore: a consistent snapshot of
 * the database, the blobs it references, and the preview signing key.
 * The server keeps running; the snapshot fixes the moment the backup describes.
 */
export function createBackup(ctx: Ctx, actor: Actor): { filename: string; stream: Readable } {
  requireAdmin(actor);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdl-backup-"));
  const snapshotFile = path.join(tmpDir, DB_FILE);
  let hashes: string[];
  let manifest: Record<string, unknown>;
  try {
    ctx.db.prepare("VACUUM INTO ?").run(snapshotFile);
    const snapshot = new DatabaseSync(snapshotFile, { readOnly: true });
    try {
      hashes = [...versionHashes(snapshot)].sort();
      manifest = {
        format: 1,
        appVersion: APP_VERSION,
        schemaVersion: one<{ user_version: number }>(snapshot, "PRAGMA user_version")!.user_version,
        createdAt: new Date().toISOString(),
        blobs: hashes.length,
      };
    } finally {
      snapshot.close();
    }
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }

  const secretFile = path.join(ctx.config.dataDir, "secret.key");
  function* entries(): Generator<TarEntry> {
    yield { name: "backup.json", data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n") };
    yield { name: DB_FILE, file: snapshotFile, mode: 0o600 };
    if (fs.existsSync(secretFile)) yield { name: "secret.key", file: secretFile, mode: 0o600 };
    for (const hash of hashes) {
      const file = ctx.blobs.pathFor(hash);
      yield { name: path.relative(ctx.config.dataDir, file).split(path.sep).join("/"), file };
    }
  }

  backupsRunning++;
  const stream = tarGz(entries());
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    backupsRunning--;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  stream.on("close", finish);
  stream.on("end", finish);
  stream.on("error", finish);

  audit(ctx, actor, "backup.create", "system", null, { blobs: hashes.length });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return { filename: `project-documents-backup-${stamp}.tar.gz`, stream };
}
