import { now, transaction } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { assertSlug, slugify, uniqueSlug } from "../lib/names.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import { requireWritable } from "./users.js";

export type ProjectRole = "owner" | "editor" | "viewer";
export type Visibility = "private" | "workspace";
/** What an actor may do in a project. Admins act as owners everywhere. */
export type Access = ProjectRole;

const RANK: Record<Access, number> = { viewer: 1, editor: 2, owner: 3 };

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  visibility: Visibility;
  created_by: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export function accessFor(ctx: Ctx, actor: Actor, project: ProjectRow): Access | null {
  if (actor.user.role === "admin") return "owner";
  const m = one<{ role: ProjectRole }>(
    ctx.db,
    "SELECT role FROM project_members WHERE project_id = ? AND user_id = ?",
    project.id,
    actor.user.id,
  );
  if (m) return m.role;
  return project.visibility === "workspace" ? "viewer" : null;
}

/**
 * Loads a project and checks the actor has at least `need` access.
 * Private projects the actor cannot see report 404, so their existence is not revealed.
 */
export function loadProject(
  ctx: Ctx,
  actor: Actor,
  slug: string,
  need: Access = "viewer",
): { project: ProjectRow; access: Access } {
  const project = one<ProjectRow>(ctx.db, "SELECT * FROM projects WHERE slug = ?", slug);
  if (!project) throw notFound("Project");
  const access = accessFor(ctx, actor, project);
  if (!access) throw notFound("Project");
  if (RANK[access] < RANK[need]) {
    throw forbidden(`This needs ${need} access to project "${slug}"`);
  }
  if (need !== "viewer") {
    requireWritable(actor);
    if (project.archived_at && need === "editor") {
      throw conflict(`Project "${slug}" is archived; unarchive it before making changes`);
    }
  }
  return { project, access };
}

/** SQL condition, over alias `p`, for projects the actor may view. Binds the user id twice. */
export const VISIBLE_SQL = `(? = 'admin' OR p.visibility = 'workspace' OR EXISTS (
  SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?))`;
export const visibleParams = (actor: Actor) => [actor.user.role, actor.user.id] as const;

/**
 * Drafts are private until published: only whoever made one sees it, and admins, who see
 * everything and can deal with a draft its author left behind. Every query that lists or
 * loads documents for a person applies this, here as a check on a row and below as SQL over
 * the documents alias given. Binds two values.
 */
export const canSeeDraft = (actor: Actor, d: { draft: number; created_by: string }) =>
  d.draft === 0 || d.created_by === actor.user.id || actor.user.role === "admin";
export const draftVisibleSql = (alias: string) => `(${alias}.draft = 0 OR ${alias}.created_by = ? OR ? = 'admin')`;
export const draftParams = (actor: Actor) => [actor.user.id, actor.user.role] as const;

function publicProject(p: ProjectRow, extra: { access?: Access | null; documentCount?: number } = {}) {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    description: p.description,
    visibility: p.visibility,
    createdBy: p.created_by,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    archived: p.archived_at !== null,
    archivedAt: p.archived_at,
    ...extra,
  };
}

export function listProjects(ctx: Ctx, actor: Actor, opts: { includeArchived?: boolean } = {}) {
  const rows = all<ProjectRow & { document_count: number; member_role: ProjectRole | null }>(
    ctx.db,
    `SELECT p.*,
       (SELECT COUNT(*) FROM documents a WHERE a.project_id = p.id AND a.deleted_at IS NULL AND ${draftVisibleSql("a")}) AS document_count,
       (SELECT role FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?) AS member_role
     FROM projects p
     WHERE ${VISIBLE_SQL} AND (? OR p.archived_at IS NULL)
     ORDER BY p.updated_at DESC`,
    ...draftParams(actor),
    actor.user.id,
    ...visibleParams(actor),
    opts.includeArchived ? 1 : 0,
  );
  return rows.map(({ document_count, member_role, ...p }) =>
    publicProject(p, {
      access: actor.user.role === "admin" ? "owner" : (member_role ?? "viewer"),
      documentCount: document_count,
    }),
  );
}

export function createProject(
  ctx: Ctx,
  actor: Actor,
  input: { name: string; slug?: string | undefined; description?: string | undefined; visibility?: Visibility | undefined },
) {
  requireWritable(actor);
  const name = input.name.trim();
  if (!name) throw badRequest("Project name is required");
  return transaction(ctx.db, () => {
    const taken = (s: string) => !!one(ctx.db, "SELECT 1 FROM projects WHERE slug = ?", s);
    let slug: string;
    if (input.slug) {
      slug = assertSlug(input.slug, "project slug");
      if (taken(slug)) throw conflict(`A project with slug "${slug}" already exists`);
    } else {
      slug = uniqueSlug(slugify(name), taken);
    }
    const ts = now();
    const row: ProjectRow = {
      id: newId(),
      slug,
      name,
      description: input.description?.trim() ?? "",
      visibility: input.visibility ?? "private",
      created_by: actor.user.id,
      created_at: ts,
      updated_at: ts,
      archived_at: null,
    };
    run(
      ctx.db,
      `INSERT INTO projects (id, slug, name, description, visibility, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.slug,
      row.name,
      row.description,
      row.visibility,
      row.created_by,
      ts,
      ts,
    );
    run(
      ctx.db,
      "INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, 'owner', ?)",
      row.id,
      actor.user.id,
      ts,
    );
    audit(ctx, actor, "project.create", "project", row.id, { slug, visibility: row.visibility });
    return publicProject(row, { access: "owner", documentCount: 0 });
  });
}

export function getProject(ctx: Ctx, actor: Actor, slug: string) {
  const { project, access } = loadProject(ctx, actor, slug);
  const count = one<{ n: number }>(
    ctx.db,
    `SELECT COUNT(*) AS n FROM documents a WHERE a.project_id = ? AND a.deleted_at IS NULL AND ${draftVisibleSql("a")}`,
    project.id,
    ...draftParams(actor),
  )!.n;
  return publicProject(project, { access, documentCount: count });
}

/**
 * Slugs are part of every document reference (project/document@v3), so they cannot be
 * changed here: a rename would break every link that already points at the project.
 */
export function updateProject(
  ctx: Ctx,
  actor: Actor,
  slug: string,
  patch: {
    name?: string | undefined;
    description?: string | undefined;
    visibility?: Visibility | undefined;
    archived?: boolean | undefined;
  },
) {
  const { project } = loadProject(ctx, actor, slug, "owner");
  const next: ProjectRow = {
    ...project,
    name: patch.name?.trim() || project.name,
    description: patch.description?.trim() ?? project.description,
    visibility: patch.visibility ?? project.visibility,
    archived_at:
      patch.archived === undefined ? project.archived_at : patch.archived ? (project.archived_at ?? now()) : null,
    updated_at: now(),
  };
  run(
    ctx.db,
    `UPDATE projects SET name = ?, description = ?, visibility = ?, archived_at = ?, updated_at = ?
     WHERE id = ?`,
    next.name,
    next.description,
    next.visibility,
    next.archived_at,
    next.updated_at,
    project.id,
  );
  audit(ctx, actor, "project.update", "project", project.id, patch);
  return getProject(ctx, actor, slug);
}

/** Permanently deletes a project and all of its documents. Stored files are kept on disk. */
export function deleteProject(ctx: Ctx, actor: Actor, slug: string): void {
  const { project } = loadProject(ctx, actor, slug, "owner");
  transaction(ctx.db, () => {
    run(
      ctx.db,
      "DELETE FROM documents_fts WHERE document_id IN (SELECT id FROM documents WHERE project_id = ?)",
      project.id,
    );
    run(ctx.db, "DELETE FROM projects WHERE id = ?", project.id);
    audit(ctx, actor, "project.delete", "project", project.id, { slug });
  });
}

// ---------------------------------------------------------------------- members

export function listMembers(ctx: Ctx, actor: Actor, slug: string) {
  const { project } = loadProject(ctx, actor, slug);
  return all<{ user_id: string; email: string; name: string; role: ProjectRole; added_at: string }>(
    ctx.db,
    `SELECT m.user_id, u.email, u.name, m.role, m.added_at
     FROM project_members m JOIN users u ON u.id = m.user_id
     WHERE m.project_id = ? ORDER BY m.added_at`,
    project.id,
  ).map((m) => ({ userId: m.user_id, email: m.email, name: m.name, role: m.role, addedAt: m.added_at }));
}

function ownerCount(ctx: Ctx, projectId: string): number {
  return one<{ n: number }>(
    ctx.db,
    "SELECT COUNT(*) AS n FROM project_members WHERE project_id = ? AND role = 'owner'",
    projectId,
  )!.n;
}

export function setMember(ctx: Ctx, actor: Actor, slug: string, userId: string, role: ProjectRole) {
  const { project } = loadProject(ctx, actor, slug, "owner");
  transaction(ctx.db, () => {
    const user = one<{ disabled: number }>(ctx.db, "SELECT disabled FROM users WHERE id = ?", userId);
    if (!user) throw notFound("User");
    if (user.disabled) throw badRequest("That user is disabled");
    const current = one<{ role: ProjectRole }>(
      ctx.db,
      "SELECT role FROM project_members WHERE project_id = ? AND user_id = ?",
      project.id,
      userId,
    );
    if (current?.role === "owner" && role !== "owner" && ownerCount(ctx, project.id) <= 1) {
      throw conflict("A project must keep at least one owner");
    }
    run(
      ctx.db,
      `INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role`,
      project.id,
      userId,
      role,
      now(),
    );
    audit(ctx, actor, "project.member_set", "project", project.id, { userId, role });
  });
  return listMembers(ctx, actor, slug);
}

export function removeMember(ctx: Ctx, actor: Actor, slug: string, userId: string): void {
  // Anyone may leave a project; removing someone else needs owner access.
  const need: Access = userId === actor.user.id ? "viewer" : "owner";
  const { project } = loadProject(ctx, actor, slug, need);
  requireWritable(actor);
  transaction(ctx.db, () => {
    const current = one<{ role: ProjectRole }>(
      ctx.db,
      "SELECT role FROM project_members WHERE project_id = ? AND user_id = ?",
      project.id,
      userId,
    );
    if (!current) throw notFound("Member");
    if (current.role === "owner" && ownerCount(ctx, project.id) <= 1) {
      throw conflict("A project must keep at least one owner");
    }
    run(ctx.db, "DELETE FROM project_members WHERE project_id = ? AND user_id = ?", project.id, userId);
    audit(ctx, actor, "project.member_remove", "project", project.id, { userId });
  });
}
