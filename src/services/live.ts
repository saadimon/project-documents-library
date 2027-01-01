import { all } from "../db/query.js";
import type { Actor, Ctx } from "./context.js";
import { accessFor, type ProjectRow } from "./projects.js";

/**
 * Live updates: tells open browsers that something they can see has changed, so they fetch
 * it again. An event says only where ("project": its slug) or that the person's own
 * background jobs ("activity") or notifications moved; what changed is read through the normal API, with its
 * access checks, so nothing here needs to know about drafts or roles beyond project access.
 *
 * Subscribers live in this process's memory, which is all one process needs. With more than
 * one replica (design rule 1's breakpoint) changes would have to travel between them.
 */

export type LiveEvent = { project: string } | { activity: true } | { notifications: true };

interface Subscriber {
  /** As they were when the stream opened; streams are short-lived, so a lost role is soon noticed. */
  actor: Actor;
  send(event: LiveEvent): void;
  close(): void;
}

const subscribers = new Set<Subscriber>();
/** Changes wait a moment and go out once: a save touches a document, its tags and its search index together. */
const FLUSH_MS = 200;
const projects = new Set<string>();
const files = new Set<string>();
let timer: NodeJS.Timeout | null = null;

/** Starts sending `actor` the changes they may see. Returns how to stop. */
export function subscribe(actor: Actor, send: Subscriber["send"], close: Subscriber["close"] = () => {}): () => void {
  const s = { actor, send, close };
  subscribers.add(s);
  return () => void subscribers.delete(s);
}

function flush(ctx: Ctx): void {
  timer = null;
  const ids = [...projects];
  const hashes = [...files];
  projects.clear();
  files.clear();
  if (!subscribers.size) return;
  let rows: ProjectRow[];
  try {
    const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");
    rows = all<ProjectRow>(
      ctx.db,
      `SELECT * FROM projects WHERE id IN (${marks(ids.length)}) OR id IN (
         SELECT d.project_id FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.blob_hash IN (${marks(hashes.length)}))`,
      ...ids,
      ...hashes,
    );
    for (const s of subscribers) {
      for (const p of rows) if (accessFor(ctx, s.actor, p)) s.send({ project: p.slug });
    }
  } catch (err) {
    console.warn(`Live updates skipped: ${(err as Error).message}`); // the database closed under a late change
  }
}

function schedule(ctx: Ctx): void {
  timer ??= setTimeout(() => flush(ctx), FLUSH_MS).unref();
}

/** Something in this project changed: its documents, their tags, tasks or comments. */
export function projectChanged(ctx: Ctx, projectId: string): void {
  if (!subscribers.size) return;
  projects.add(projectId);
  schedule(ctx);
}

/** Something keyed by a stored file changed (its text, its summary): every project holding that file hears. */
export function fileChanged(ctx: Ctx, blobHash: string): void {
  if (!subscribers.size) return;
  files.add(blobHash);
  schedule(ctx);
}

/** One of this person's background jobs started, moved on or ended. */
export function activityChanged(userId: string): void {
  for (const s of subscribers) if (s.actor.user.id === userId) s.send({ activity: true });
}

/** This person has a new notification, or read some. */
export function notificationsChanged(userId: string): void {
  for (const s of subscribers) if (s.actor.user.id === userId) s.send({ notifications: true });
}

/** At shutdown: open streams would otherwise hold the server open. */
export function closeLiveStreams(): void {
  for (const s of subscribers) s.close();
  subscribers.clear();
}
