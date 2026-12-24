import Anthropic from "@anthropic-ai/sdk";
import { now } from "../db/index.js";
import { one, run } from "../db/query.js";
import { seal, unseal } from "../lib/crypto.js";
import { badRequest } from "../lib/errors.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import type { Engine } from "./llm.js";
import { requireWritable } from "./users.js";

/**
 * Each user's own Claude API key (from the Claude Console; a claude.ai subscription can't
 * be used here). It runs only the summaries and form autofill that user asks for, so nobody
 * spends someone else's credit. Stored sealed under SECRET_KEY and never sent back.
 */

/** Models offered, cheapest first. Haiku is plenty for summaries and form filling. */
export const CLAUDE_MODELS = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"] as const;
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

interface KeyRow {
  sealed_key: string;
  key_hint: string;
  model: ClaudeModel;
  updated_at: string;
}

const row = (ctx: Ctx, userId: string) =>
  one<KeyRow>(ctx.db, "SELECT sealed_key, key_hint, model, updated_at FROM claude_keys WHERE user_id = ?", userId);

/** What the settings page shows: never the key, only its last characters. */
export function claudeSettings(ctx: Ctx, actor: Actor) {
  const r = row(ctx, actor.user.id);
  if (!r) return { configured: false as const };
  // A key sealed under an earlier SECRET_KEY can't be read: ask for it again.
  const usable = unseal(ctx.config.secretKey, r.sealed_key) !== null;
  return { configured: true as const, hint: r.key_hint, model: r.model, usable, updatedAt: r.updated_at };
}

/** Saves a key (checked with Anthropic first, which costs nothing) or changes the model of the saved one. */
export async function setClaudeKey(ctx: Ctx, actor: Actor, input: { apiKey?: string | undefined; model: ClaudeModel }) {
  requireWritable(actor);
  const existing = row(ctx, actor.user.id);
  const apiKey = input.apiKey?.trim() || (existing ? unseal(ctx.config.secretKey, existing.sealed_key) : null);
  if (!apiKey) throw badRequest("Enter your Claude API key");
  try {
    await new Anthropic({ apiKey, maxRetries: 1, timeout: 20_000 }).models.retrieve(input.model);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw badRequest("Anthropic didn't accept this key. Copy it again from the Claude Console.");
    if (err instanceof Anthropic.PermissionDeniedError || err instanceof Anthropic.NotFoundError) {
      throw badRequest(`This key can't use ${input.model}. Check the key's workspace in the Claude Console.`);
    }
    if (err instanceof Anthropic.APIConnectionError) throw badRequest("Couldn't reach Anthropic to check the key. Try again shortly.");
    throw err;
  }
  run(
    ctx.db,
    `INSERT INTO claude_keys (user_id, sealed_key, key_hint, model, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET sealed_key = excluded.sealed_key, key_hint = excluded.key_hint,
       model = excluded.model, updated_at = excluded.updated_at`,
    actor.user.id,
    seal(ctx.config.secretKey, apiKey),
    apiKey.slice(-4),
    input.model,
    now(),
  );
  audit(ctx, actor, input.apiKey ? "user.claude_key_set" : "user.claude_model_set", "user", actor.user.id, { model: input.model });
  return claudeSettings(ctx, actor);
}

export function removeClaudeKey(ctx: Ctx, actor: Actor): void {
  requireWritable(actor);
  if (run(ctx.db, "DELETE FROM claude_keys WHERE user_id = ?", actor.user.id).changes) {
    audit(ctx, actor, "user.claude_key_removed", "user", actor.user.id);
  }
}

/** The actor's Claude, ready to call, or null when they haven't added a usable key. */
export function claudeEngine(ctx: Ctx, actor: Actor): Engine | null {
  const r = row(ctx, actor.user.id);
  const apiKey = r ? unseal(ctx.config.secretKey, r.sealed_key) : null;
  return r && apiKey ? { kind: "claude", apiKey, model: r.model } : null;
}

/** The engine a person asked for, or a 400 saying why it can't run. */
export function engineFor(ctx: Ctx, actor: Actor, choice: "claude" | "local"): Engine {
  if (choice === "local") {
    if (!ctx.config.llm) throw badRequest("This server has no local model set up (LLM_URL)");
    return { kind: "local" };
  }
  const engine = claudeEngine(ctx, actor);
  if (!engine) throw badRequest("Add your Claude API key in Settings first");
  return engine;
}

/** Which engines this person can choose from, for the UI. */
export function engineChoices(ctx: Ctx, actor: Actor) {
  const claude = claudeEngine(ctx, actor);
  return {
    local: ctx.config.llm ? { model: ctx.config.llm.model, visionModel: ctx.config.llm.visionModel } : null,
    claude: claude?.kind === "claude" ? { model: claude.model } : null,
  };
}
