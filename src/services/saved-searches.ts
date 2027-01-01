/**
 * Searches a person keeps to run again: a name and the search page's own query string (its
 * words and filters), so opening one is just opening that link. They are private to whoever
 * saved them, and a saved search stores no results: it finds what the person can see when
 * they run it.
 */
import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { newId } from "../lib/crypto.js";
import { badRequest, notFound } from "../lib/errors.js";
import type { Actor, Ctx } from "./context.js";

const MAX_SAVED = 50;

export function listSavedSearches(ctx: Ctx, actor: Actor) {
  return all<{ id: string; name: string; query: string }>(ctx.db, "SELECT id, name, query FROM saved_searches WHERE user_id = ? ORDER BY name COLLATE NOCASE", actor.user.id);
}

export function saveSearch(ctx: Ctx, actor: Actor, input: { name: string; query: string }) {
  const name = input.name.trim();
  if (!name) throw badRequest("Give the search a name");
  const { n } = one<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM saved_searches WHERE user_id = ?", actor.user.id)!;
  if (n >= MAX_SAVED) throw badRequest(`You can keep ${MAX_SAVED} searches. Delete one first.`);
  const saved = { id: newId(), name, query: input.query };
  run(ctx.db, "INSERT INTO saved_searches (id, user_id, name, query, created_at) VALUES (?, ?, ?, ?, ?)", saved.id, actor.user.id, saved.name, saved.query, now());
  return saved;
}

export function deleteSavedSearch(ctx: Ctx, actor: Actor, id: string): void {
  const { changes } = run(ctx.db, "DELETE FROM saved_searches WHERE id = ? AND user_id = ?", id, actor.user.id);
  if (!changes) throw notFound("Saved search");
}
