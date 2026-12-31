import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { notFound } from "../lib/errors.js";
import { formatRef } from "../lib/names.js";
import type { Actor, Ctx } from "./context.js";
import { activityChanged } from "./live.js";

/**
 * What a person's background jobs are doing (drafts being filled in, summaries being
 * written, tasks being found, a project's brief being written), for the notifications the web UI shows while they get on with
 * other work. Stored, so a finished job's notification outlives a restart. The jobs
 * themselves run in this process: one a restart cut short is marked failed when the server
 * next starts, and the person who started a job can stop it.
 */

export type ActivityState = "running" | "done" | "failed" | "stopped";

interface ActivityRow {
  id: string;
  /** "brief" is a project's, so its slug is "". */
  kind: "draft" | "summary" | "tasks" | "brief";
  title: string;
  project: string;
  slug: string;
  state: ActivityState;
  message: string;
  started_at: string;
  finished_at: string | null;
}

const KEEP = 20;
const MAX_AGE_MS = 24 * 60 * 60_000;
/** What stops each running job. A job with none here did not survive a restart. */
const controllers = new Map<string, AbortController>();

export interface Tracker {
  /** Aborted when the person stops the job: pass it to the engine the job's model calls use. */
  signal: AbortSignal;
  step(message: string): void;
  done(message: string, title?: string): void;
  /** How the job ended early. After a stop, this only says how far it got. */
  fail(error: string): void;
}

/** `title` is the document's, as it was called when the job started. */
export function track(ctx: Ctx, userId: string, init: Pick<ActivityRow, "kind" | "title" | "project" | "slug" | "message">): Tracker {
  const id = newId();
  const controller = new AbortController();
  controllers.set(id, controller);
  run(
    ctx.db,
    "INSERT INTO activity (id, user_id, kind, title, project, slug, state, message, started_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)",
    id, userId, init.kind, init.title, init.project, init.slug, init.message, now(),
  );
  // Finished jobs past the newest few go, so the table stays as small as the list people see.
  run(
    ctx.db,
    `DELETE FROM activity WHERE user_id = ? AND state <> 'running'
       AND id NOT IN (SELECT id FROM activity WHERE user_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?)`,
    userId, userId, KEEP,
  );
  activityChanged(userId);
  // Only a running job changes, so nothing a job says after it was stopped replaces "stopped".
  const finish = (state: "done" | "failed", message: string, title?: string) => {
    controllers.delete(id);
    run(
      ctx.db,
      "UPDATE activity SET state = ?, message = ?, title = COALESCE(?, title), finished_at = ? WHERE id = ? AND state = 'running'",
      state, message, title ?? null, now(), id,
    );
    activityChanged(userId);
  };
  return {
    signal: controller.signal,
    step: (message) => {
      run(ctx.db, "UPDATE activity SET message = ? WHERE id = ? AND state = 'running'", message, id);
      activityChanged(userId);
    },
    done: (message, title) => finish("done", message, title),
    fail: (error) => {
      if (!controller.signal.aborted) return finish("failed", error);
      controllers.delete(id);
      run(ctx.db, "UPDATE activity SET message = ? WHERE id = ? AND state = 'stopped'", error, id);
      activityChanged(userId);
    },
  };
}

/** The person's recent jobs, newest first. */
export function listActivity(ctx: Ctx, actor: Actor) {
  const cutoff = new Date(Date.now() - MAX_AGE_MS).toISOString();
  return all<ActivityRow>(
    ctx.db,
    `SELECT id, kind, title, project, slug, state, message, started_at, finished_at FROM activity
     WHERE user_id = ? AND (state = 'running' OR finished_at > ?) ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    actor.user.id, cutoff, KEEP,
  ).map((a) => ({
    id: a.id,
    kind: a.kind,
    title: a.title,
    ref: a.slug ? formatRef(a.project, a.slug) : a.project,
    project: a.project,
    slug: a.slug,
    state: a.state,
    /** What it is doing now, or how it ended. */
    message: a.message,
    startedAt: a.started_at,
    finishedAt: a.finished_at,
  }));
}

const own = (ctx: Ctx, actor: Actor, id: string) => {
  const row = one<{ state: ActivityState }>(ctx.db, "SELECT state FROM activity WHERE id = ? AND user_id = ?", id, actor.user.id);
  if (!row) throw notFound("Activity");
  return row;
};

/** Hides a finished job's notification. Running jobs can't be dismissed. */
export function dismissActivity(ctx: Ctx, actor: Actor, id: string): void {
  if (own(ctx, actor, id).state !== "running") run(ctx.db, "DELETE FROM activity WHERE id = ?", id);
}

/**
 * Stops one of the person's running jobs: the model request in flight is dropped and no more
 * are made. What the job had already saved (tasks found so far, a draft's details) stays.
 */
export function stopActivity(ctx: Ctx, actor: Actor, id: string): void {
  if (own(ctx, actor, id).state !== "running") return;
  // Marked first: aborting can run the job's own failure handler, which then finds it stopped.
  run(ctx.db, "UPDATE activity SET state = 'stopped', message = 'Stopped', finished_at = ? WHERE id = ? AND state = 'running'", now(), id);
  controllers.get(id)?.abort();
  activityChanged(actor.user.id);
}

/** At startup: jobs still marked running belonged to the process that went away. */
export function failInterruptedActivity(ctx: Ctx): void {
  run(
    ctx.db,
    "UPDATE activity SET state = 'failed', message = 'Interrupted when the server restarted. Start it again.', finished_at = ? WHERE state = 'running'",
    now(),
  );
}
