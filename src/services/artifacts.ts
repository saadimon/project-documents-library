import path from "node:path";
import { now, transaction } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import {
  ARTIFACT_TYPES,
  defaultMimeType,
  type ArtifactType,
} from "../lib/artifact-types.js";
import { newId } from "../lib/crypto.js";
import { PREVIEW_TTL_SECONDS, signPreview } from "../preview/token.js";
import { badRequest, conflict, notFound, tooLarge } from "../lib/errors.js";
import { assertSlug, formatRef, normalizeTags, parseRef, slugify, uniqueSlug } from "../lib/names.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import { loadProject, type ProjectRow } from "./projects.js";
import { indexArtifact, removeFromIndex } from "./search.js";
import { addTagsTo, removeTagFrom, setTagsOf, tagsOf } from "./tags.js";
import { userSummary } from "./users.js";

export interface ArtifactRow {
  id: string;
  project_id: string;
  slug: string;
  title: string;
  type: ArtifactType;
  description: string;
  source_url: string | null;
  latest_version: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface VersionRow {
  id: string;
  artifact_id: string;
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
  type?: ArtifactType | undefined;
  description?: string | undefined;
  sourceUrl?: string | null | undefined;
  tags?: string[] | undefined;
  content: string;
  encoding?: "utf8" | "base64" | undefined;
  mimeType?: string | undefined;
  filename?: string | undefined;
  message?: string | undefined;
}

const EXTENSION_TYPES: Record<string, ArtifactType> = {
  ".html": "html",
  ".htm": "html",
  ".jsx": "react",
  ".tsx": "react",
  ".md": "markdown",
  ".markdown": "markdown",
  ".svg": "svg",
  ".mmd": "mermaid",
  ".mermaid": "mermaid",
  ".json": "json",
  ".csv": "csv",
  ".txt": "text",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".webp": "image",
};

const EXTENSION_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

function inferType(filename: string | undefined, mimeType: string | undefined): ArtifactType {
  const ext = filename ? path.extname(filename).toLowerCase() : "";
  if (ext && EXTENSION_TYPES[ext]) return EXTENSION_TYPES[ext];
  if (ext) return "code";
  if (mimeType) {
    const match = (Object.entries(ARTIFACT_TYPES) as [ArtifactType, string][]).find(
      ([t, m]) => m === mimeType && t !== "code" && t !== "other",
    );
    if (match) return match[0];
    if (mimeType.startsWith("image/")) return "image";
  }
  return "text";
}

function inferMime(type: ArtifactType, filename: string | undefined): string {
  const ext = filename ? path.extname(filename).toLowerCase() : "";
  return EXTENSION_MIME[ext] ?? defaultMimeType(type);
}

function decode(ctx: Ctx, content: string, encoding: "utf8" | "base64"): Buffer {
  if (encoding === "base64") {
    const clean = content.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw badRequest("content is not valid base64");
    content = clean;
  }
  const data = Buffer.from(content, encoding);
  if (data.length === 0) throw badRequest("content must not be empty");
  if (data.length > ctx.config.maxArtifactBytes) {
    throw tooLarge(`Artifact is ${data.length} bytes; the limit is ${ctx.config.maxArtifactBytes}`);
  }
  return data;
}

function latestVersionRow(ctx: Ctx, a: ArtifactRow): VersionRow {
  return one<VersionRow>(
    ctx.db,
    "SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?",
    a.id,
    a.latest_version,
  )!;
}

function findArtifact(ctx: Ctx, project: ProjectRow, slug: string): ArtifactRow | undefined {
  return one<ArtifactRow>(
    ctx.db,
    "SELECT * FROM artifacts WHERE project_id = ? AND slug = ?",
    project.id,
    slug,
  );
}

function publicVersion(ctx: Ctx, v: VersionRow, projectSlug: string, artifactSlug: string) {
  return {
    version: v.version,
    ref: formatRef(projectSlug, artifactSlug, v.version),
    size: v.size,
    mimeType: v.mime_type,
    filename: v.filename,
    sha256: v.blob_hash,
    message: v.message,
    createdBy: userSummary(ctx, v.created_by),
    createdAt: v.created_at,
  };
}

function detail(ctx: Ctx, project: ProjectRow, a: ArtifactRow) {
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
    previewable: PREVIEWABLE_TYPES.has(a.type),
    latestVersion: a.latest_version,
    latest: publicVersion(ctx, latestVersionRow(ctx, a), project.slug, a.slug),
    createdBy: userSummary(ctx, a.created_by),
    createdAt: a.created_at,
    updatedAt: a.updated_at,
    deleted: a.deleted_at !== null,
  };
}

export type ArtifactDetail = ReturnType<typeof detail>;

/**
 * Saves an artifact.
 *  - mode "create": makes a new artifact; fails if `slug` is given and already taken.
 *  - mode "upsert": `slug` is required; adds a new version if it exists, else creates it.
 * Saving content identical to the latest version records no new version. Tags given on
 * save are added to the artifact's existing tags; use setTags to replace them.
 */
export function saveArtifact(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  input: SaveInput,
  mode: "create" | "upsert",
): ArtifactDetail & { created: boolean; unchanged: boolean } {
  const { project } = loadProject(ctx, actor, projectSlug, "editor");
  if (mode === "upsert" && !input.slug) throw badRequest("slug is required");
  if (input.slug) assertSlug(input.slug, "artifact slug");
  const tags = input.tags ? normalizeTags(input.tags) : [];
  const data = decode(ctx, input.content, input.encoding ?? "utf8");
  // Written before the transaction: blobs are immutable and content-addressed, so a
  // rolled-back save leaves at worst an unreferenced file, never a corrupt one.
  const hash = ctx.blobs.put(data);
  const filename = input.filename?.trim() || null;

  return transaction(ctx.db, () => {
    const ts = now();
    const existing = input.slug ? findArtifact(ctx, project, input.slug) : undefined;
    if (existing && mode === "create") {
      throw conflict(`Artifact "${formatRef(project.slug, existing.slug)}" already exists`);
    }

    let artifact: ArtifactRow;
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
      artifact = {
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
        insertVersion(ctx, actor, artifact, hash, data.length, mimeType, filename ?? latest.filename, input.message, ts);
      }
      run(
        ctx.db,
        `UPDATE artifacts SET title = ?, type = ?, description = ?, source_url = ?, latest_version = ?,
           updated_at = ?, deleted_at = NULL
         WHERE id = ?`,
        artifact.title,
        artifact.type,
        artifact.description,
        artifact.source_url,
        artifact.latest_version,
        ts,
        artifact.id,
      );
    } else {
      created = true;
      const title = input.title?.trim() || filename || input.slug;
      if (!title) throw badRequest("title is required when creating an artifact");
      const taken = (s: string) => !!findArtifact(ctx, project, s);
      const slug = input.slug ?? uniqueSlug(slugify(title), taken);
      const type = input.type ?? inferType(filename ?? undefined, input.mimeType);
      const mimeType = input.mimeType ?? inferMime(type, filename ?? undefined);
      artifact = {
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
      };
      run(
        ctx.db,
        `INSERT INTO artifacts (id, project_id, slug, title, type, description, source_url,
           latest_version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        artifact.id,
        artifact.project_id,
        artifact.slug,
        artifact.title,
        artifact.type,
        artifact.description,
        artifact.source_url,
        artifact.created_by,
        ts,
        ts,
      );
      insertVersion(ctx, actor, artifact, hash, data.length, mimeType, filename, input.message, ts);
    }

    if (tags.length) addTagsTo(ctx, artifact.id, tags);
    indexArtifact(ctx, artifact, data, latestVersionRow(ctx, artifact).mime_type);
    touchProject(ctx, project.id, ts);
    audit(ctx, actor, created ? "artifact.create" : "artifact.save", "artifact", artifact.id, {
      ref: formatRef(project.slug, artifact.slug, artifact.latest_version),
      unchanged,
    });
    return { ...detail(ctx, project, artifact), created, unchanged };
  });
}

function insertVersion(
  ctx: Ctx,
  actor: Actor,
  a: ArtifactRow,
  hash: string,
  size: number,
  mimeType: string,
  filename: string | null,
  message: string | undefined,
  ts: string,
): void {
  run(
    ctx.db,
    `INSERT INTO artifact_versions (id, artifact_id, version, blob_hash, size, mime_type, filename,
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
}

/** Loads an artifact with the access check. Deleted artifacts are visible only to editors. */
export function loadArtifact(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  need: "viewer" | "editor" = "viewer",
) {
  const { project, access } = loadProject(ctx, actor, projectSlug, need);
  const artifact = findArtifact(ctx, project, slug);
  if (!artifact || (artifact.deleted_at && access === "viewer")) throw notFound("Artifact");
  return { project, artifact, access };
}

export function getArtifact(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { project, artifact } = loadArtifact(ctx, actor, projectSlug, slug);
  return detail(ctx, project, artifact);
}

export function listVersions(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { project, artifact } = loadArtifact(ctx, actor, projectSlug, slug);
  return all<VersionRow>(
    ctx.db,
    "SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC",
    artifact.id,
  ).map((v) => publicVersion(ctx, v, project.slug, artifact.slug));
}

export function getContent(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  version?: number,
) {
  const { project, artifact } = loadArtifact(ctx, actor, projectSlug, slug);
  const v = one<VersionRow>(
    ctx.db,
    "SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?",
    artifact.id,
    version ?? artifact.latest_version,
  );
  if (!v) throw notFound(`Version ${version}`);
  return {
    data: ctx.blobs.get(v.blob_hash),
    version: publicVersion(ctx, v, project.slug, artifact.slug),
    artifact: { title: artifact.title, slug: artifact.slug, type: artifact.type },
  };
}

/** Types the preview server can render. Everything else is shown as source in the UI. */
export const PREVIEWABLE_TYPES: ReadonlySet<ArtifactType> = new Set([
  "html",
  "react",
  "markdown",
  "svg",
  "mermaid",
  "image",
]);

/** Issues a short-lived signed link that renders one version on the preview origin. */
export function previewLink(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  version?: number,
) {
  const { artifact } = loadArtifact(ctx, actor, projectSlug, slug);
  if (!PREVIEWABLE_TYPES.has(artifact.type)) {
    throw badRequest(`Artifacts of type "${artifact.type}" have no rendered preview; read their source instead`);
  }
  const v = one<VersionRow>(
    ctx.db,
    "SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?",
    artifact.id,
    version ?? artifact.latest_version,
  );
  if (!v) throw notFound(`Version ${version}`);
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
  return one<VersionRow & { type: ArtifactType; title: string; deleted_at: string | null }>(
    ctx.db,
    `SELECT v.*, a.type, a.title, a.deleted_at FROM artifact_versions v
     JOIN artifacts a ON a.id = v.artifact_id WHERE v.id = ?`,
    versionId,
  );
}

/** Resolves "project/artifact" or "project/artifact@v3" to artifact detail plus that version. */
export function resolveRef(ctx: Ctx, actor: Actor, ref: string) {
  const parsed = parseRef(ref);
  const { project, artifact } = loadArtifact(ctx, actor, parsed.project, parsed.artifact);
  const versionNumber = parsed.version ?? artifact.latest_version;
  const v = one<VersionRow>(
    ctx.db,
    "SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?",
    artifact.id,
    versionNumber,
  );
  if (!v) throw notFound(`Version ${versionNumber} of ${formatRef(project.slug, artifact.slug)}`);
  return {
    ...detail(ctx, project, artifact),
    version: publicVersion(ctx, v, project.slug, artifact.slug),
  };
}

export function updateArtifact(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  patch: {
    title?: string | undefined;
    type?: ArtifactType | undefined;
    description?: string | undefined;
    sourceUrl?: string | null | undefined;
  },
) {
  const { project, artifact } = loadArtifact(ctx, actor, projectSlug, slug, "editor");
  if (artifact.deleted_at) throw conflict("Restore this artifact before editing it");
  const next: ArtifactRow = {
    ...artifact,
    title: patch.title?.trim() || artifact.title,
    type: patch.type ?? artifact.type,
    description: patch.description?.trim() ?? artifact.description,
    source_url: patch.sourceUrl === undefined ? artifact.source_url : patch.sourceUrl,
    updated_at: now(),
  };
  transaction(ctx.db, () => {
    run(
      ctx.db,
      "UPDATE artifacts SET title = ?, type = ?, description = ?, source_url = ?, updated_at = ? WHERE id = ?",
      next.title,
      next.type,
      next.description,
      next.source_url,
      next.updated_at,
      next.id,
    );
    const latest = latestVersionRow(ctx, next);
    indexArtifact(ctx, next, ctx.blobs.get(latest.blob_hash), latest.mime_type);
    audit(ctx, actor, "artifact.update", "artifact", next.id, patch);
  });
  return detail(ctx, project, next);
}

/** Soft delete: the artifact and its versions stay restorable by project editors. */
export function deleteArtifact(ctx: Ctx, actor: Actor, projectSlug: string, slug: string): void {
  const { artifact } = loadArtifact(ctx, actor, projectSlug, slug, "editor");
  if (artifact.deleted_at) return;
  transaction(ctx.db, () => {
    run(ctx.db, "UPDATE artifacts SET deleted_at = ? WHERE id = ?", now(), artifact.id);
    removeFromIndex(ctx, artifact.id);
    audit(ctx, actor, "artifact.delete", "artifact", artifact.id, { ref: `${projectSlug}/${slug}` });
  });
}

export function restoreArtifact(ctx: Ctx, actor: Actor, projectSlug: string, slug: string) {
  const { project, artifact } = loadArtifact(ctx, actor, projectSlug, slug, "editor");
  const restored = { ...artifact, deleted_at: null, updated_at: now() };
  transaction(ctx.db, () => {
    run(ctx.db, "UPDATE artifacts SET deleted_at = NULL, updated_at = ? WHERE id = ?", restored.updated_at, artifact.id);
    const latest = latestVersionRow(ctx, restored);
    indexArtifact(ctx, restored, ctx.blobs.get(latest.blob_hash), latest.mime_type);
    audit(ctx, actor, "artifact.restore", "artifact", artifact.id);
  });
  return detail(ctx, project, restored);
}

// ------------------------------------------------------------------------- tags

function editTags(
  ctx: Ctx,
  actor: Actor,
  projectSlug: string,
  slug: string,
  change: (artifactId: string) => void,
) {
  const { project, artifact } = loadArtifact(ctx, actor, projectSlug, slug, "editor");
  if (artifact.deleted_at) throw conflict("Restore this artifact before editing it");
  transaction(ctx.db, () => {
    change(artifact.id);
    audit(ctx, actor, "artifact.tags", "artifact", artifact.id, { tags: tagsOf(ctx, artifact.id) });
  });
  return detail(ctx, project, artifact);
}

export const setTags = (ctx: Ctx, actor: Actor, p: string, a: string, tags: string[]) =>
  editTags(ctx, actor, p, a, (id) => setTagsOf(ctx, id, tags));

export const addTags = (ctx: Ctx, actor: Actor, p: string, a: string, tags: string[]) =>
  editTags(ctx, actor, p, a, (id) => addTagsTo(ctx, id, tags));

export const removeTag = (ctx: Ctx, actor: Actor, p: string, a: string, tag: string) =>
  editTags(ctx, actor, p, a, (id) => {
    if (!removeTagFrom(ctx, id, tag)) throw notFound("Tag on this artifact");
  });
