import { newId } from "../lib/crypto.js";
import { notFound } from "../lib/errors.js";
import type { Actor } from "./context.js";

/**
 * What a person's background jobs are doing (drafts being filled in, summaries being
 * written, tasks being found), for the notifications the web UI shows while they get on with other work.
 * Kept in memory: a restart forgets it, and the documents themselves say where they stand.
 */

export interface Activity {
  id: string;
  kind: "draft" | "summary" | "tasks";
  /** The document, as it was called when the job started. */
  title: string;
  ref: string;
  project: string;
  slug: string;
  state: "running" | "done" | "failed";
  /** What it is doing now, or how it ended. */
  message: string;
  startedAt: string;
  finishedAt: string | null;
}

const KEEP = 20;
const MAX_AGE_MS = 24 * 60 * 60_000;
const byUser = new Map<string, Activity[]>();

export interface Tracker {
  step(message: string): void;
  done(message: string, title?: string): void;
  fail(error: string): void;
}

export function track(userId: string, init: Pick<Activity, "kind" | "title" | "ref" | "project" | "slug" | "message">): Tracker {
  const entry: Activity = { ...init, id: newId(), state: "running", startedAt: new Date().toISOString(), finishedAt: null };
  const list = [entry, ...(byUser.get(userId) ?? [])].slice(0, KEEP);
  byUser.set(userId, list);
  const finish = (state: "done" | "failed", message: string) => {
    Object.assign(entry, { state, message, finishedAt: new Date().toISOString() });
  };
  return {
    step: (message) => void (entry.message = message),
    done: (message, title) => {
      if (title) entry.title = title;
      finish("done", message);
    },
    fail: (error) => finish("failed", error),
  };
}

/** The person's recent jobs, newest first. */
export function listActivity(actor: Actor): Activity[] {
  const cutoff = Date.now() - MAX_AGE_MS;
  const list = (byUser.get(actor.user.id) ?? []).filter((a) => a.state === "running" || Date.parse(a.finishedAt!) > cutoff);
  byUser.set(actor.user.id, list);
  return list;
}

/** Hides a finished job's notification. Running jobs can't be dismissed. */
export function dismissActivity(actor: Actor, id: string): void {
  const list = byUser.get(actor.user.id) ?? [];
  const entry = list.find((a) => a.id === id);
  if (!entry) throw notFound("Activity");
  if (entry.state !== "running") byUser.set(actor.user.id, list.filter((a) => a !== entry));
}
