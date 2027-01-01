import { now, transaction } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { inferMime, inferType, type DocumentType } from "../lib/document-types.js";
import { newId } from "../lib/crypto.js";
import { canRender } from "../preview/render.js";
import { PREVIEW_TTL_SECONDS, signPreview } from "../preview/token.js";
import { badRequest, conflict, notFound, tooLarge } from "../lib/errors.js";
import { assertSlug, formatRef, normalizeTags, parseRef, slugify, uniqueSlug } from "../lib/names.js";
import { audit } from "./audit.js";
import { projectChanged } from "./live.js";
import type { Actor, Ctx } from "./context.js";
import { notify } from "./notifications.js";
import { canSeeDraft, loadProject, type ProjectRow } from "./projects.js";
import { indexDocument, removeFromIndex } from "./search.js";
import { addTagsTo, removeTagFrom, setTagsOf, tagsOf } from "./tags.js";
import { claimUpload } from "./uploads.js";
import { userSummary } from "./users.js";

export interface DocumentRow {
  id: string;
  project_id: string;
  slug: string;
  title: string;
  type: DocumentType;
  description: string;
  source_url: string | null;
  latest_version: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** 1 while the details are being filled in or await review: private to its author until published (see canSeeDraft). */
  draft: number;
}

export interface VersionRow {
  id: string;
  document_id: string;
  version: number;
  blob_hash: string;
  size: number;
  mime_type: string;
  filename: string | null;
  message: string;
  created_by: string;
  created_at: string;
}

export interface SaveInput {
  slug?: string | undefined;
  title?: string | undefined;
  type?: DocumentType | undefined;
  description?: string | undefined;
  sourceUrl?: string | null | undefined;
  tags?: string[] | undefined;
  /** The bytes inline, for text and small files. Or: */
  content?: string | undefined;
  encoding?: "utf8" | "base64" | undefined;
  /** An upload id from POST /api/uploads, for large files. */
  upload?: string | undefined;
  mimeType?: string | undefined;
  filename?: string | undefined;
  message?: string | undefined;
  /** Create it as a draft. Saving a new version leaves a document's draft state alone. */
  draft?: boolean | undefined;
}

/**
 * Inline content travels inside JSON (and MCP calls), so it stays small; bigger files go
 * through a streamed upload, up to MAX_DOCUMENT_BYTES.
 */
export const INLINE_MAX_BYTES = 25 * 1024 * 1024;

function decode(ctx: Ctx, content: string, encoding: "utf8" | "base64"): Buffer {
  if (encoding === "base64") {
    const clean = content.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw badRequest("content is not valid base64");
    content = clean;
  }
  const data = Buffer.from(content, encoding);
  if (data.length === 0) throw badRequest("content must not be empty");
  const limit = Math.min(INLINE_MAX_BYTES, ctx.config.maxDocumentBytes);
  if (data.length > limit) {
    throw tooLarge(`Inline content is ${data.length} bytes; the limit is ${limit}. Upload larger files through /api/uploads.`);
  }
  return data;
}

function latestVersionRow(ctx: Ctx, a: DocumentRow): VersionRow {
  return one<VersionRow>(
    ctx.db,
    "SELECT * FROM document_versions WHERE document_id = ? AND version = ?",
    a.id,
    a.latest_version,
  )!;
}

function findDocument(ctx: Ctx, project: ProjectRow, slug: string): DocumentRow | undefined {
  return one<DocumentRow>(
    ctx.db,
    "SELECT * FROM documents WHERE project_id = ? AND slug = ?",
    project.id,
    slug,
  );
}

function publicVersion(ctx: Ctx, v: VersionRow, projectSlug: string, documentSlug: string) {
  return {
    version: v.version,
    ref: formatRef(projectSlug, documentSlug, v.version),
    size: v.size,
    mimeType: v.mime_type,
    filename: v.filename,
    sha256: v.blob_hash,
    message: v.message,
    createdBy: userSummary(ctx, v.created_by),
    createdAt: v.created_at,
  };
}

function detail(ctx: Ctx, project: ProjectRow, a: DocumentRow) {
  const latest = latestVersionRow(ctx, a);
  return {
    id: a.id,
    ref: formatRef(project.slug, a.slug),
    project: project.slug,
    slug: a.slug,
    title: a.title,
    type: a.type,
    description: a.description,
    sourceUrl: a.source_url,
    tags: tagsOf(ctx, a.id),
    previewable: canRender(a.type, latest.mime_type),
    latestVersion: a.latest_version,
    latest: publicVersion(ctx, latest, project.slug, a.slug),
    createdBy: userSummary(ctx, a.created_by),
    createdAt: a.created_at,
    updatedAt: a.updated_at,
    deleted: a.deleted_at !== null,
    draft: a.draft === 1,
  };
}

export type DocumentDetail = ReturnType<typeof detail>;

/**
 * Saves a document.
 *  - mode "create": makes a new document; fails if `slug` is given and already taken.
 *  - mode "upsert": `slug` is required; adds a new version if it exists, else creates it.
 * Saving content identical to the latest version records no new version. Tags given on
 * save are added to the document's existing tags; use setTags to replace them.
 */
export function saveDocument(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  input: SaveInput,
  mode: "create" | "upsert",
): DocumentDetail & { created: boolean; unchanged: boolean } {
  const { project } = loadProject(ctx, actor, projectSlug, "editor");
  if (mode === "upsert" && !input.slug) throw badRequest("slug is required");
  if (input.slug) assertSlug(input.slug, "document slug");
  const tags = input.tags ? normalizeTags(input.tags) : [];
  if ((input.content === undefined) === (input.upload === undefined)) throw badRequest("Send either content or upload");
  // Written before the transaction: blobs are immutable and content-addressed, so a
  // rolled-back save leaves at worst an unreferenced file, never a corrupt one.
  const inline = input.content === undefined ? null : ctx.blobs.put(decode(ctx, input.content, input.encoding ?? "utf8"));
  const filename = input.filename?.trim() || null;

  return transaction(ctx.db, () => {
    const ts = now();
    const blob = inline
      ? { blob_hash: inline, size: ctx.blobs.size(inline) }
      : claimUpload(ctx, actor, input.upload!);
    const hash = blob.blob_hash;
    const existing = input.slug ? findDocument(ctx, project, input.slug) : undefined;
    if (existing && mode === "create") {
      throw conflict(`Document "${formatRef(project.slug, existing.slug)}" already exists`);
    }
    // Someone else's private draft holds this slug: it can't be read, so it can't be given a new version.
    if (existing && !canSeeDraft(actor, existing)) throw conflict(`The slug "${existing.slug}" is already taken in this project`);

    let document: DocumentRow;
    let created = false;
    let unchanged = false;

    if (existing) {
      const latest = latestVersionRow(ctx, existing);
      const type = input.type ?? existing.type;
      const mimeType =
        input.mimeType ?? (type === existing.type ? latest.mime_type : inferMime(type, filename ?? undefined));
      unchanged =
        latest.blob_hash === hash &&
        latest.mime_type === mimeType &&
        (filename === null || filename === latest.filename);
      document = {
        ...existing,
        title: input.title?.trim() || existing.title,
        type,
        description: input.description?.trim() ?? existing.description,
        source_url: input.sourceUrl === undefined ? existing.source_url : input.sourceUrl,
        latest_version: unchanged ? existing.latest_version : existing.latest_version + 1,
        updated_at: ts,
        deleted_at: null,
      };
      if (!unchanged) {
        insertVersion(ctx, actor, document, hash, blob.size, mimeType, filename ?? latest.filename, input.message, ts);
      }
      run(
        ctx.db,
        `UPDATE documents SET title = ?, type = ?, description = ?, source_url = ?, latest_version = ?,
           updated_at = ?, deleted_at = NULL
         WHERE id = ?`,
        document.title,
        document.type,
        document.description,
        document.source_url,
        document.latest_version,
        ts,
        document.id,
      );
    } else {
      created = true;
      const title = input.title?.trim() || filename || input.slug;
      if (!title) throw badRequest("title is required when creating a document");
      const taken = (s: string) => !!findDocument(ctx, project, s);
      const slug = input.slug ?? uniqueSlug(slugify(title), taken);
      const type = input.type ?? inferType(filename ?? undefined, input.mimeType);
      const mimeType = input.mimeType ?? inferMime(type, filename ?? undefined);
      document = {
        id: newId(),
        project_id: project.id,
        slug,
        title,
        type,
        description: input.description?.trim() ?? "",
        source_url: input.sourceUrl ?? null,
        latest_version: 1,
        created_by: actor.user.id,
        created_at: ts,
        updated_at: ts,
        deleted_at: null,
        draft: input.draft ? 1 : 0,
      };
      run(
        ctx.db,
        `INSERT INTO documents (id, project_id, slug, title, type, description, source_url,
           latest_version, created_by, created_at, updated_at, draft)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        document.id,
        document.project_id,
        document.slug,
        document.title,
        document.type,
        document.description,
        document.source_url,
        document.created_by,
        ts,
        ts,
        document.draft,
      );
      insertVersion(ctx, actor, document, hash, blob.size, mimeType, filename, input.message, ts);
    }

    if (tags.length) addTagsTo(ctx, document.id, tags);
    indexDocument(ctx, document);
    touchProject(ctx, project.id, ts);
    audit(ctx, actor, created ? "document.create" : "document.save", "document", document.id, {
      ref: formatRef(project.slug, document.slug, document.latest_version),
      unchanged,
    });
    if (!unchanged) notify(ctx, actor, document, { kind: created ? "document" : "version", version: document.latest_version });
    return { ...detail(ctx, project, document), created, unchanged };
  });
}

function insertVersion(
  ctx: Ctx,
  actor: Actor,
  a: DocumentRow,
  hash: string,
  size: number,
  mimeType: string,
  filename: string | null,
  message: string | undefined,
  ts: string,
): void {
  run(
    ctx.db,
    `INSERT INTO document_versions (id, document_id, version, blob_hash, size, mime_type, filename,
       message, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId(),
    a.id,
    a.latest_version,
    hash,
    size,
    mimeType,
    filename,
    message?.trim() ?? "",
    actor.user.id,
    ts,
  );
}

function touchProject(ctx: Ctx, projectId: string, ts: string): void {
  run(ctx.db, "UPDATE projects SET updated_at = ? WHERE id = ?", ts, projectId);
  projectChanged(ctx, projectId);
}

/**
 * Loads a document with the access check. Deleted documents are visible only to editors, and
 * someone else's draft looks the same as a document that doesn't exist.
 */
export function loadDocument(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  need: "viewer" | "editor" = "viewer",
) {
  const { project, access } = loadProject(ctx, actor, projectSlug, need);
  const document = findDocument(ctx, project, slug);
  if (!document || !canSeeDraft(actor, document) || (document.deleted_at && access === "viewer")) throw notFound("Document");
  return { project, document, access };
}

export function getDocument(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { project, document } = loadDocument(ctx, actor, projectSlug, slug);
  return detail(ctx, project, document);
}

export function listVersions(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { project, document } = loadDocument(ctx, actor, projectSlug, slug);
  return all<VersionRow>(
    ctx.db,
    "SELECT * FROM document_versions WHERE document_id = ? ORDER BY version DESC",
    document.id,
  ).map((v) => publicVersion(ctx, v, project.slug, document.slug));
}

export function getContent(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  version?: number,
) {
  const { project, document } = loadDocument(ctx, actor, projectSlug, slug);
  const v = one<VersionRow>(
    ctx.db,
    "SELECT * FROM document_versions WHERE document_id = ? AND version = ?",
    document.id,
    version ?? document.latest_version,
  );
  if (!v) throw notFound(`Version ${version}`);
  return {
    file: ctx.blobs.pathFor(v.blob_hash),
    blobHash: v.blob_hash,
    version: publicVersion(ctx, v, project.slug, document.slug),
    document: { title: document.title, slug: document.slug, type: document.type },
  };
}

/** Issues a short-lived signed link that renders one version on the preview origin. */
export function previewLink(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  version?: number,
) {
  const { document } = loadDocument(ctx, actor, projectSlug, slug);
  const v = one<VersionRow>(
    ctx.db,
    "SELECT * FROM document_versions WHERE document_id = ? AND version = ?",
    document.id,
    version ?? document.latest_version,
  );
  if (!v) throw notFound(`Version ${version}`);
  if (!canRender(document.type, v.mime_type)) {
    throw badRequest(`This ${document.type} file has no rendered preview; download it or read its text instead`);
  }
  const exp = Math.floor(Date.now() / 1000) + PREVIEW_TTL_SECONDS;
  const token = signPreview(ctx.config.secretKey, { vid: v.id, exp });
  return {
    url: `${ctx.config.previewUrl}/v/${token}`,
    version: v.version,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/** For the preview server: what a verified preview link points at, if it still exists. */
export function previewTarget(ctx: Ctx, versionId: string) {
  return one<VersionRow & { type: DocumentType; title: string; deleted_at: string | null }>(
    ctx.db,
    `SELECT v.*, a.type, a.title, a.deleted_at FROM document_versions v
     JOIN documents a ON a.id = v.document_id WHERE v.id = ?`,
    versionId,
  );
}

/** Resolves "project/document" or "project/document@v3" to document detail plus that version. */
export function resolveRef(ctx: Ctx, actor: Actor, ref: string) {
  const parsed = parseRef(ref);
  const { project, document } = loadDocument(ctx, actor, parsed.project, parsed.document);
  const versionNumber = parsed.version ?? document.latest_version;
  const v = one<VersionRow>(
    ctx.db,
    "SELECT * FROM document_versions WHERE document_id = ? AND version = ?",
    document.id,
    versionNumber,
  );
  if (!v) throw notFound(`Version ${versionNumber} of ${formatRef(project.slug, document.slug)}`);
  return {
    ...detail(ctx, project, document),
    version: publicVersion(ctx, v, project.slug, document.slug),
  };
}

export function updateDocument(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  patch: {
    title?: string | undefined;
    type?: DocumentType | undefined;
    description?: string | undefined;
    sourceUrl?: string | null | undefined;
    /** false publishes a draft, for everyone who can see the project. Publishing can't be undone. */
    draft?: boolean | undefined;
  },
) {
  const { project, document } = loadDocument(ctx, actor, projectSlug, slug, "editor");
  if (document.deleted_at) throw conflict("Restore this document before editing it");
  // It would vanish for everyone but its first author, whoever asked.
  if (patch.draft && !document.draft) throw badRequest("A published document can't be made a draft again");
  const next: DocumentRow = {
    ...document,
    title: patch.title?.trim() || document.title,
    type: patch.type ?? document.type,
    description: patch.description?.trim() ?? document.description,
    source_url: patch.sourceUrl === undefined ? document.source_url : patch.sourceUrl,
    draft: patch.draft === undefined ? document.draft : patch.draft ? 1 : 0,
    updated_at: now(),
  };
  transaction(ctx.db, () => {
    run(
      ctx.db,
      "UPDATE documents SET title = ?, type = ?, description = ?, source_url = ?, draft = ?, updated_at = ? WHERE id = ?",
      next.title,
      next.type,
      next.description,
      next.source_url,
      next.draft,
      next.updated_at,
      next.id,
    );
    indexDocument(ctx, next);
    const published = document.draft === 1 && next.draft === 0;
    audit(ctx, actor, published ? "document.publish" : "document.update", "document", next.id, patch);
    // Publishing is when the project's watchers first get to see it.
    if (published) notify(ctx, actor, next, { kind: "document", version: next.latest_version });
  });
  projectChanged(ctx, project.id);
  return detail(ctx, project, next);
}

/** Soft delete: the document and its versions stay restorable by project editors. */
export function deleteDocument(ctx: Ctx, actor: Actor, projectSlug: string, slug: string): void {
  const { document } = loadDocument(ctx, actor, projectSlug, slug, "editor");
  if (document.deleted_at) return;
  transaction(ctx.db, () => {
    run(ctx.db, "UPDATE documents SET deleted_at = ? WHERE id = ?", now(), document.id);
    removeFromIndex(ctx, document.id);
    audit(ctx, actor, "document.delete", "document", document.id, { ref: `${projectSlug}/${slug}` });
  });
  projectChanged(ctx, document.project_id);
}

export function restoreDocument(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { project, document } = loadDocument(ctx, actor, projectSlug, slug, "editor");
  const restored = { ...document, deleted_at: null, updated_at: now() };
  transaction(ctx.db, () => {
    run(ctx.db, "UPDATE documents SET deleted_at = NULL, updated_at = ? WHERE id = ?", restored.updated_at, document.id);
    indexDocument(ctx, restored);
    audit(ctx, actor, "document.restore", "document", document.id);
  });
  projectChanged(ctx, project.id);
  return detail(ctx, project, restored);
}

// ------------------------------------------------------------------------- tags

function editTags(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  change: (documentId: string) => void,
) {
  const { project, document } = loadDocument(ctx, actor, projectSlug, slug, "editor");
  if (document.deleted_at) throw conflict("Restore this document before editing it");
  transaction(ctx.db, () => {
    change(document.id);
    audit(ctx, actor, "document.tags", "document", document.id, { tags: tagsOf(ctx, document.id) });
  });
  projectChanged(ctx, project.id);
  return detail(ctx, project, document);
}

export const setTags = (ctx: Ctx, actor: Actor, p: string, a: string, tags: string[]) =>
  editTags(ctx, actor, p, a, (id) => setTagsOf(ctx, id, tags));

export const addTags = (ctx: Ctx, actor: Actor, p: string, a: string, tags: string[]) =>
  editTags(ctx, actor, p, a, (id) => addTagsTo(ctx, id, tags));

export const removeTag = (ctx: Ctx, actor: Actor, p: string, a: string, tag: string) =>
  editTags(ctx, actor, p, a, (id) => {
    if (!removeTagFrom(ctx, id, tag)) throw notFound("Tag on this document");
  });
