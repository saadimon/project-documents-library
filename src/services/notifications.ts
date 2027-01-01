/**
 * Watching and mentions. A person watches a document or a whole project and is then told
 * about its new versions, new documents and comments; writing "@Their Name" in a comment tells
 * that person whether they watch or not.
 *
 * A notification is only a pointer: who did what to which document. Its words (the
 * document's title, the comment) are read when it is listed, with the reader's access as it
 * is then, so losing access to a project hides what was said about it. Nobody is told about
 * a document they can't open, and nobody is told about what they did themselves.
 */
import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { badRequest } from "../lib/errors.js";
import type { Actor, Ctx } from "./context.js";
import { loadDocument, type DocumentRow } from "./documents.js";
import { notificationsChanged } from "./live.js";
import { mailEnabled, sendMail, signature } from "./mail.js";
import { draftParams, draftVisibleSql, loadProject, VISIBLE_SQL, visibleParams } from "./projects.js";
import { requireWritable } from "./users.js";

const MAX_LISTED = 100;
const EXCERPT_CHARS = 200;
const KEEP_DAYS = 90;

/** What happened: a new document in a watched project, a new version, a comment, or a comment naming the person. */
type Kind = "document" | "version" | "comment" | "mention";

/**
 * People who can open document `d` of project `p` right now, over the aliases u, p and d:
 * the same rules as accessFor and canSeeDraft, for many people at once.
 */
export const CAN_OPEN = `u.disabled = 0
  AND (u.role = 'admin' OR p.visibility = 'workspace' OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = u.id))
  AND (d.draft = 0 OR d.created_by = u.id OR u.role = 'admin')`;

interface Person {
  id: string;
  name: string;
}

// ---------------------------------------------------------------------- watching

/**
 * Whether the person watches this project and, when one is named, this document; and whether
 * they asked for the project's email (`email` is null when this server sends none).
 */
export function watching(ctx: Ctx, actor: Actor, projectSlug: string, slug?: string) {
  const { project } = loadProject(ctx, actor, projectSlug);
  const document = slug ? loadDocument(ctx, actor, projectSlug, slug).document : null;
  return {
    project: !!one(ctx.db, "SELECT 1 FROM project_watches WHERE user_id = ? AND project_id = ?", actor.user.id, project.id),
    document: !!document && !!one(ctx.db, "SELECT 1 FROM document_watches WHERE user_id = ? AND document_id = ?", actor.user.id, document.id),
    email: mailEnabled(ctx) ? !!one(ctx.db, "SELECT 1 FROM project_emails WHERE user_id = ? AND project_id = ?", actor.user.id, project.id) : null,
  };
}

/**
 * Turns a project's email on or off for the person. It is off until asked for. On, they are
 * mailed about documents other people add to the project while they watch it, and reminded
 * of its tasks due in their name. Turning it on starts watching the project, since that is
 * what the document mail follows.
 */
export function setProjectEmail(ctx: Ctx, actor: Actor, projectSlug: string, on: boolean) {
  requireWritable(actor);
  if (!mailEnabled(ctx)) throw badRequest("Email isn't set up on this server");
  const { project } = loadProject(ctx, actor, projectSlug);
  if (on) {
    run(ctx.db, "INSERT OR IGNORE INTO project_emails (user_id, project_id, created_at) VALUES (?, ?, ?)", actor.user.id, project.id, now());
    run(ctx.db, "INSERT OR IGNORE INTO project_watches (user_id, project_id, created_at) VALUES (?, ?, ?)", actor.user.id, project.id, now());
  } else run(ctx.db, "DELETE FROM project_emails WHERE user_id = ? AND project_id = ?", actor.user.id, project.id);
  return watching(ctx, actor, projectSlug);
}

/** Starts or stops watching a project, or one document of it. Anyone who can see it may. */
export function setWatching(ctx: Ctx, actor: Actor, projectSlug: string, slug: string | undefined, on: boolean) {
  requireWritable(actor);
  const { project } = loadProject(ctx, actor, projectSlug);
  const document = slug ? loadDocument(ctx, actor, projectSlug, slug).document : null;
  const [table, column, id] = document ? ["document_watches", "document_id", document.id] : ["project_watches", "project_id", project.id];
  if (on) run(ctx.db, `INSERT OR IGNORE INTO ${table} (user_id, ${column}, created_at) VALUES (?, ?, ?)`, actor.user.id, id, now());
  else run(ctx.db, `DELETE FROM ${table} WHERE user_id = ? AND ${column} = ?`, actor.user.id, id);
  return watching(ctx, actor, projectSlug, slug);
}

// ---------------------------------------------------------------------- mentions

const openers = (ctx: Ctx, d: DocumentRow) =>
  all<Person>(
    ctx.db,
    `SELECT u.id, u.name FROM users u JOIN documents d ON d.id = ? JOIN projects p ON p.id = d.project_id WHERE ${CAN_OPEN} ORDER BY u.name COLLATE NOCASE`,
    d.id,
  );

/** The people a comment on this document can name: everyone who can open it. */
export function mentionable(ctx: Ctx, actor: Actor, projectSlug: string, slug: string): Person[] {
  return openers(ctx, loadDocument(ctx, actor, projectSlug, slug).document);
}

/**
 * Who a comment names: "@" followed by a person's whole name, whatever its case. Longer
 * names are looked for first, so "@Mira Santos" isn't also taken for a Mira.
 */
function mentionedIn(body: string, people: Person[]): Set<string> {
  let text = body.toLowerCase();
  const found = new Set<string>();
  if (!text.includes("@")) return found;
  for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
    const name = `@${p.name.trim().toLowerCase()}`;
    if (name.length < 2) continue;
    for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
      // "@Sam" isn't the start of "@Samira".
      if (/[\p{L}\p{N}]/u.test(text[at + name.length] ?? "")) continue;
      found.add(p.id);
      text = text.slice(0, at) + " ".repeat(name.length) + text.slice(at + name.length);
    }
  }
  return found;
}

// ------------------------------------------------------------------------ telling

/**
 * Tells the people who watch this document or its project, and the people a comment names,
 * about something `actor` just did to it. On an edited comment only people it newly names
 * are told.
 */
export function notify(
  ctx: Ctx,
  actor: Actor,
  document: DocumentRow,
  event: { kind: Exclude<Kind, "mention">; version: number; comment?: { id: string; body: string; edited?: boolean } },
): void {
  const people = openers(ctx, document).filter((p) => p.id !== actor.user.id);
  if (!people.length) return;
  const watchers = new Set(
    all<{ user_id: string }>(
      ctx.db,
      "SELECT user_id FROM document_watches WHERE document_id = ? UNION SELECT user_id FROM project_watches WHERE project_id = ?",
      document.id,
      document.project_id,
    ).map((w) => w.user_id),
  );
  const named = event.comment ? mentionedIn(event.comment.body, people) : new Set<string>();
  const ts = now();
  const told: string[] = [];
  for (const p of people) {
    const kind: Kind | null = named.has(p.id) ? "mention" : watchers.has(p.id) && !event.comment?.edited ? event.kind : null;
    if (!kind) continue;
    // One notification a person for each comment, however often it is edited.
    if (event.comment && one(ctx.db, "SELECT 1 FROM notifications WHERE user_id = ? AND comment_id = ?", p.id, event.comment.id)) continue;
    run(
      ctx.db,
      "INSERT INTO notifications (id, user_id, kind, document_id, version, comment_id, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      newId(),
      p.id,
      kind,
      document.id,
      event.version,
      event.comment?.id ?? null,
      actor.user.id,
      ts,
    );
    notificationsChanged(p.id);
    told.push(p.id);
  }
  if (event.kind === "document" && told.length) mailNewDocument(ctx, actor, document, told);
  run(ctx.db, "DELETE FROM notifications WHERE created_at < ?", new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString());
}

/**
 * Mails those of `told` who asked for the project's email about a document someone else
 * added. Sent a moment later, outside the save that caused it, and only if that save stood.
 */
function mailNewDocument(ctx: Ctx, actor: Actor, document: DocumentRow, told: string[]): void {
  if (!mailEnabled(ctx)) return;
  setImmediate(() => {
    try {
      const to = all<{ email: string; project: string; name: string }>(
        ctx.db,
        `SELECT u.email, p.slug AS project, p.name FROM project_emails e JOIN users u ON u.id = e.user_id
         JOIN documents d ON d.id = ? JOIN projects p ON p.id = d.project_id
         WHERE e.project_id = d.project_id AND d.deleted_at IS NULL AND u.id IN (${told.map(() => "?").join(", ")})`,
        document.id,
        ...told,
      );
      for (const r of to) {
        void sendMail(ctx, {
          to: r.email,
          subject: `${actor.user.name} added "${document.title}" to ${r.name}`,
          text: `${actor.user.name} added a document to ${r.name}, a project you watch:\n\n${document.title}\n${ctx.config.baseUrl}/p/${r.project}/d/${document.slug}\n\nYou get this because email is on for the project. Turn it off with the Email button on the project's page.${signature(ctx)}`,
        }).catch((err: Error) => console.warn(`Couldn't send mail about a new document: ${err.message}`));
      }
    } catch (err) {
      console.warn(`Couldn't send mail about a new document: ${(err as Error).message}`); // the database closed meanwhile
    }
  });
}

// ------------------------------------------------------------------------ reading

interface Row {
  id: string;
  kind: Kind;
  version: number;
  created_at: string;
  read_at: string | null;
  project: string;
  slug: string;
  title: string;
  actor_name: string | null;
  body: string | null;
}

/** Over n, d and p: the notifications whose document the person can still open. Binds the user id, then access. */
const READABLE = `n.user_id = ? AND d.deleted_at IS NULL AND ${VISIBLE_SQL} AND ${draftVisibleSql("d")}`;
const FROM = "FROM notifications n JOIN documents d ON d.id = n.document_id JOIN projects p ON p.id = d.project_id";

/** The person's latest notifications, newest first, and how many they haven't read. */
export function listNotifications(ctx: Ctx, actor: Actor) {
  const binds = [actor.user.id, ...visibleParams(actor), ...draftParams(actor)];
  const rows = all<Row>(
    ctx.db,
    `SELECT n.id, n.kind, n.version, n.created_at, n.read_at, p.slug AS project, d.slug, d.title, a.name AS actor_name, c.body
     ${FROM} LEFT JOIN users a ON a.id = n.actor_id LEFT JOIN comments c ON c.id = n.comment_id
     WHERE ${READABLE} ORDER BY n.created_at DESC, n.id LIMIT ?`,
    ...binds,
    MAX_LISTED,
  );
  return {
    notifications: rows.map((n) => ({
      id: n.id,
      kind: n.kind,
      document: { project: n.project, slug: n.slug, title: n.title },
      version: n.version,
      by: n.actor_name ?? "Someone",
      /** The start of the comment, for a comment or a mention. */
      excerpt: n.body ? n.body.replace(/\s+/g, " ").slice(0, EXCERPT_CHARS) : "",
      createdAt: n.created_at,
      read: n.read_at !== null,
    })),
    unread: one<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n ${FROM} WHERE ${READABLE} AND n.read_at IS NULL`, ...binds)!.n,
  };
}

/** Marks the person's notifications read: the ones given, or all of them. */
export function markRead(ctx: Ctx, actor: Actor, ids?: string[]): void {
  requireWritable(actor);
  const ts = now();
  if (!ids) run(ctx.db, "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL", ts, actor.user.id);
  else for (const id of ids) run(ctx.db, "UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL", ts, id, actor.user.id);
  notificationsChanged(actor.user.id);
}
