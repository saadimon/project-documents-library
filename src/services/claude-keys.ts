import Anthropic from "@anthropic-ai/sdk";
import { now } from "../db/index.js";
import { one, run } from "../db/query.js";
import { seal, unseal } from "../lib/crypto.js";
import { badRequest } from "../lib/errors.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import type { Engine } from "./llm.js";
import { providerEngines } from "./providers.js";
import { requireWritable } from "./users.js";

/**
 * Each user's own Claude API key (from the Claude Console; a claude.ai subscription can't
 * be used here). It runs only the summaries and form autofill that user asks for, so nobody
 * spends someone else's credit. Stored sealed under SECRET_KEY and never sent back.
 */

export interface ClaudeModel {
  id: string;
  name: string;
  /** The model family, such as "opus"; null when Anthropic names none. */
  line: string | null;
}

/** Families from most to least capable: Anthropic's list doesn't rank them. One not here yet goes last. */
const LINES = ["mythos", "fable", "opus", "sonnet", "haiku"];
const rank = (m: ClaudeModel) => (m.line && LINES.includes(m.line) ? LINES.indexOf(m.line) : LINES.length);

/**
 * The models a key can use, newest first, asked from Anthropic each time so new ones appear
 * without an app update. Leaves out those on their way to retirement and those that would
 * reject our requests (see llm.ts: low effort, JSON output, images). Listing costs nothing.
 */
async function modelsFor(apiKey: string): Promise<ClaudeModel[]> {
  const models = [];
  try {
    for await (const m of new Anthropic({ apiKey, maxRetries: 1, timeout: 20_000 }).models.list({ limit: 100 })) {
      const can = m.capabilities;
      if (m.lifecycle === "active" && can?.effort.low.supported && can.structured_outputs.supported && can.image_input.supported) {
        models.push({ id: m.id, name: m.display_name, line: m.line });
      }
    }
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw badRequest("Anthropic didn't accept this key. Copy it again from the Claude Console.");
    if (err instanceof Anthropic.PermissionDeniedError) throw badRequest("This key can't list models. Check its workspace in the Claude Console.");
    if (err instanceof Anthropic.APIError) throw badRequest("Couldn't get the list of models from Anthropic. Try again shortly.");
    throw err;
  }
  return models;
}

interface KeyRow {
  sealed_key: string;
  key_hint: string;
  model: string;
  /** JSON list of model ids offered for a single run, beside the default. */
  menu_models: string;
  updated_at: string;
}

const row = (ctx: Ctx, userId: string) =>
  one<KeyRow>(ctx.db, "SELECT sealed_key, key_hint, model, menu_models, updated_at FROM claude_keys WHERE user_id = ?", userId);

/** What the settings page shows: never the key, only its last characters. */
export function claudeSettings(ctx: Ctx, actor: Actor) {
  const r = row(ctx, actor.user.id);
  if (!r) return { configured: false as const };
  // A key sealed under an earlier SECRET_KEY can't be read: ask for it again.
  const usable = unseal(ctx.config.secretKey, r.sealed_key) !== null;
  return { configured: true as const, hint: r.key_hint, model: r.model, menuModels: JSON.parse(r.menu_models) as string[], usable, updatedAt: r.updated_at };
}

/** The models the actor's saved key can use, for the settings page: by family, most capable first, newest first within each. */
export async function claudeModels(ctx: Ctx, actor: Actor): Promise<ClaudeModel[]> {
  const engine = claudeEngine(ctx, actor);
  if (engine?.kind !== "claude") throw badRequest("Add your Claude API key in Settings first");
  return (await modelsFor(engine.apiKey)).sort((a, b) => rank(a) - rank(b));
}

/**
 * Saves a key, or changes the saved one's model or the models offered for single runs, checking
 * all of them with Anthropic first.
 * With no model given, keeps the current one, or starts on the newest Haiku: the cheapest
 * line, and plenty for summaries and form filling.
 */
export async function setClaudeKey(
  ctx: Ctx,
  actor: Actor,
  input: { apiKey?: string | undefined; model?: string | undefined; menuModels?: string[] | undefined },
) {
  requireWritable(actor);
  const existing = row(ctx, actor.user.id);
  const apiKey = input.apiKey?.trim() || (existing ? unseal(ctx.config.secretKey, existing.sealed_key) : null);
  if (!apiKey) throw badRequest("Enter your Claude API key");
  // Password managers fill in login passwords here: never pass one on to Anthropic.
  if (!apiKey.startsWith("sk-ant-")) throw badRequest("That isn't a Claude API key: they start with sk-ant-. Your browser may have filled in a saved password.");
  const offered = await modelsFor(apiKey);
  const find = (id: string | undefined) => offered.find((m) => m.id === id);
  const model = input.model ? find(input.model) : (find(existing?.model) ?? offered.find((m) => m.line === "haiku") ?? offered[0]);
  if (!model) throw badRequest(`This key can't use ${input.model ?? "any suitable model"}. Check the key's workspace in the Claude Console.`);
  // The run menu keeps only models this key can use, so it never offers one that would fail.
  const menu = (input.menuModels ?? (existing ? (JSON.parse(existing.menu_models) as string[]) : [])).filter((id) => find(id));
  run(
    ctx.db,
    `INSERT INTO claude_keys (user_id, sealed_key, key_hint, model, menu_models, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET sealed_key = excluded.sealed_key, key_hint = excluded.key_hint,
       model = excluded.model, menu_models = excluded.menu_models, updated_at = excluded.updated_at`,
    actor.user.id,
    seal(ctx.config.secretKey, apiKey),
    apiKey.slice(-4),
    model.id,
    JSON.stringify([...new Set(menu)]),
    now(),
  );
  audit(ctx, actor, input.apiKey ? "user.claude_key_set" : "user.claude_model_set", "user", actor.user.id, { model: model.id });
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

/** The engine a person asked for ("local", "claude" or a provider's id), or a 400 saying why it can't run. */
export function engineFor(ctx: Ctx, actor: Actor, choice: string): Engine {
  if (choice === "local") {
    if (!ctx.config.llm) throw badRequest("This server has no local model set up (LLM_URL)");
    return { kind: "local" };
  }
  const engine = choice === "claude" ? claudeEngine(ctx, actor) : providerEngines(ctx, actor).find((e) => e.provider === choice);
  if (!engine) throw badRequest(choice === "claude" ? "Add your Claude API key in Settings first" : "Add your API key for this provider in Settings first");
  return engine;
}

/**
 * The engine for one run: the person's default Claude model, or another one their key can
 * use, checked with Anthropic first so a mistyped or unsuitable model fails here.
 */
export async function engineForRun(ctx: Ctx, actor: Actor, choice: string, model?: string): Promise<Engine> {
  const engine = engineFor(ctx, actor, choice);
  if (!model) return engine;
  if (engine.kind !== "claude") throw badRequest("A model can only be chosen for Claude");
  if (model === engine.model) return engine;
  if (!(await modelsFor(engine.apiKey)).some((m) => m.id === model)) throw badRequest(`Your Claude API key can't use ${model}`);
  return { ...engine, model };
}

/** Which engines this person can choose from, for the UI. */
export function engineChoices(ctx: Ctx, actor: Actor) {
  const claude = claudeEngine(ctx, actor);
  return {
    local: ctx.config.llm ? { model: ctx.config.llm.model, visionModel: ctx.config.llm.visionModel } : null,
    claude: claude?.kind === "claude" ? { model: claude.model } : null,
    /** Other providers the person added a key for; `id` is what to ask for as the engine. */
    others: providerEngines(ctx, actor).map((e) => ({ id: e.provider, name: e.name, model: e.model })),
  };
}
