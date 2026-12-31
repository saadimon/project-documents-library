import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { networkReason } from "../lib/background.js";
import { seal, unseal } from "../lib/crypto.js";
import { badRequest, notFound } from "../lib/errors.js";
import type { LlmProvider } from "../lib/llm-providers.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import type { Engine } from "./llm.js";
import { requireWritable } from "./users.js";

/**
 * Each user's own API keys for the hosted providers in config.providers (OpenAI, Gemini,
 * DeepSeek, Qwen, GLM, Kimi, Doubao, MiniMax), one key and one model per provider. Like a
 * Claude key, it runs only what that user asks for, is stored sealed under SECRET_KEY and is
 * never sent back.
 */

interface KeyRow {
  provider: string;
  sealed_key: string;
  key_hint: string;
  model: string;
  updated_at: string;
}

const rows = (ctx: Ctx, userId: string) => all<KeyRow>(ctx.db, "SELECT * FROM provider_keys WHERE user_id = ?", userId);

function provider(ctx: Ctx, id: string): LlmProvider {
  const p = ctx.config.providers.find((x) => x.id === id);
  if (!p) throw notFound("Provider");
  return p;
}

/** Every provider on offer, and for those the person set up: the model and the key's last characters. */
export function providerSettings(ctx: Ctx, actor: Actor) {
  const saved = new Map(rows(ctx, actor.user.id).map((r) => [r.provider, r]));
  return ctx.config.providers.map((p) => {
    const r = saved.get(p.id);
    return {
      id: p.id,
      name: p.name,
      // A key sealed under an earlier SECRET_KEY can't be read: ask for it again.
      key: r ? { hint: r.key_hint, model: r.model, usable: unseal(ctx.config.secretKey, r.sealed_key) !== null, updatedAt: r.updated_at } : null,
    };
  });
}

/**
 * The models a key can use, as the provider lists them. Refuses a key the provider rejects.
 * Empty when the provider has no list to give (Doubao names models per account).
 */
async function modelsFor(p: LlmProvider, apiKey: string): Promise<string[]> {
  let res: Response;
  try {
    res = await fetch(`${p.url}/models`, { headers: { authorization: `Bearer ${apiKey}` }, redirect: "error", signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    throw badRequest(`Couldn't reach ${p.name} (${networkReason(err)}). Try again shortly.`);
  }
  // Gemini answers 400 to a key it doesn't know.
  if (res.status === 401 || res.status === 403 || (res.status === 400 && p.id === "gemini")) {
    throw badRequest(`${p.name} didn't accept this key. Copy it again from your ${p.name} account.`);
  }
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
  const ids = (body?.data ?? []).flatMap((m) => (typeof m.id === "string" ? [m.id.replace(/^models\//, "")] : []));
  return [...new Set(ids)].sort();
}

function savedKey(ctx: Ctx, actor: Actor, id: string): string | null {
  const r = one<KeyRow>(ctx.db, "SELECT * FROM provider_keys WHERE user_id = ? AND provider = ?", actor.user.id, id);
  return r ? unseal(ctx.config.secretKey, r.sealed_key) : null;
}

/** The models to choose from, with the key typed in or the one already saved. */
export async function providerModels(ctx: Ctx, actor: Actor, id: string, apiKey?: string): Promise<string[]> {
  requireWritable(actor);
  const p = provider(ctx, id);
  const key = apiKey?.trim() || savedKey(ctx, actor, id);
  if (!key) throw badRequest(`Enter your ${p.name} API key`);
  return modelsFor(p, key);
}

/** Saves a provider's key and model, or changes the saved key's model, checking both with the provider first. */
export async function setProviderKey(ctx: Ctx, actor: Actor, id: string, input: { apiKey?: string | undefined; model: string }) {
  requireWritable(actor);
  const p = provider(ctx, id);
  const apiKey = input.apiKey?.trim() || savedKey(ctx, actor, id);
  if (!apiKey) throw badRequest(`Enter your ${p.name} API key`);
  const model = input.model.trim();
  const offered = await modelsFor(p, apiKey);
  if (offered.length && !offered.includes(model)) throw badRequest(`This key can't use "${model}" at ${p.name}`);
  run(
    ctx.db,
    `INSERT INTO provider_keys (user_id, provider, sealed_key, key_hint, model, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, provider) DO UPDATE SET sealed_key = excluded.sealed_key, key_hint = excluded.key_hint,
       model = excluded.model, updated_at = excluded.updated_at`,
    actor.user.id,
    p.id,
    seal(ctx.config.secretKey, apiKey),
    apiKey.slice(-4),
    model,
    now(),
  );
  audit(ctx, actor, input.apiKey ? "user.provider_key_set" : "user.provider_model_set", "user", actor.user.id, { provider: p.id, model });
  return providerSettings(ctx, actor);
}

export function removeProviderKey(ctx: Ctx, actor: Actor, id: string): void {
  requireWritable(actor);
  if (run(ctx.db, "DELETE FROM provider_keys WHERE user_id = ? AND provider = ?", actor.user.id, id).changes) {
    audit(ctx, actor, "user.provider_key_removed", "user", actor.user.id, { provider: id });
  }
}

/** The actor's engines at other providers, ready to call: those still on offer with a readable key. */
export function providerEngines(ctx: Ctx, actor: Actor): Extract<Engine, { kind: "api" }>[] {
  const saved = new Map(rows(ctx, actor.user.id).map((r) => [r.provider, r]));
  return ctx.config.providers.flatMap((p) => {
    const r = saved.get(p.id);
    const apiKey = r ? unseal(ctx.config.secretKey, r.sealed_key) : null;
    return r && apiKey ? [{ kind: "api" as const, provider: p.id, name: p.name, url: p.url, apiKey, model: r.model }] : [];
  });
}
