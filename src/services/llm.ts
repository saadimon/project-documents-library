import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import { StoppedError, TransientError, networkReason } from "../lib/background.js";
import { slowPost } from "../lib/slow-post.js";
import type { Ctx } from "./context.js";

/**
 * Calls a language model for summaries, descriptions and form suggestions, through one of two
 * engines: the server's local model (any OpenAI-compatible chat server; Ollama by default),
 * or a person's own Claude, with their API key. Everything sent is document content, so the
 * prompts keep it apart from the instructions, and output is shown as plain text, never markup.
 */

export type Engine = ({ kind: "local" } | { kind: "claude"; apiKey: string; model: string }) & {
  /**
   * Set for a job its person can stop (see activity.ts). Aborting it drops the request in
   * flight and refuses the job's later ones, all with StoppedError.
   */
  signal?: AbortSignal;
};

/**
 * A slow CPU takes minutes over a long prompt or a video's frames, and a local server answers
 * one request at a time, so this includes waiting behind others. Past it, something is wrong.
 */
const LOCAL_TIMEOUT_MS = 30 * 60_000;
const CLAUDE_TIMEOUT_MS = 5 * 60_000;

export interface Image {
  mime: string;
  data: Buffer;
}

export interface ChatRequest {
  system: string;
  prompt: string;
  images?: Image[];
  /** The answer's length: local models stop here. Claude is told the length in the prompt instead. */
  maxTokens: number;
}

/** Who wrote a result, as shown beside it. */
export function engineLabel(ctx: Ctx, engine: Engine, vision = false): string {
  if (engine.kind === "claude") return engine.model;
  return vision ? ctx.config.llm!.visionModel : ctx.config.llm!.model;
}

/**
 * How much text one request may carry. Small local models default to a 4,096-token context,
 * so their text goes in sections; Claude reads a whole long document at once.
 */
export const sectionChars = (engine: Engine) => (engine.kind === "claude" ? 400_000 : 8_000);

/**
 * One completion. Throws TransientError while the server is unreachable, overloaded or lacks
 * the model (the background queue pauses on those), StoppedError when the person stopped the
 * job, and Error when this input is the problem.
 */
export async function chat(ctx: Ctx, engine: Engine, req: ChatRequest): Promise<string> {
  return engine.kind === "claude" ? claudeChat(engine, req) : localChat(ctx, engine, req);
}

/** A completion that must match `schema`; both engines are asked for JSON. */
export async function chatJson<S extends z.ZodType>(ctx: Ctx, engine: Engine, req: ChatRequest, schema: S): Promise<z.infer<S>> {
  if (engine.kind === "claude") {
    const res = await claudeCall(engine, () =>
      client(engine).messages.parse(
        {
          model: engine.model,
          max_tokens: 16_000,
          system: req.system,
          messages: [{ role: "user", content: claudeContent(req) }],
          output_config: { effort: "low", format: zodOutputFormat(schema) },
        },
        { signal: engine.signal },
      ),
    );
    if (res.parsed_output == null) throw new Error(`${engine.model} didn't return the expected fields`);
    return res.parsed_output as z.infer<S>;
  }
  const raw = await localChat(ctx, engine, req, true);
  let value: unknown;
  try {
    value = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error(`${ctx.config.llm!.model} didn't return JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${ctx.config.llm!.model} didn't return the expected fields`);
  return parsed.data;
}

// ------------------------------------------------------------------------- local

async function localChat(ctx: Ctx, engine: Engine, req: ChatRequest, json = false): Promise<string> {
  if (engine.signal?.aborted) throw new StoppedError();
  const { url, model: textModel, visionModel } = ctx.config.llm!;
  const model = req.images?.length ? visionModel : textModel;
  const host = new URL(url).host;
  const content = req.images?.length
    ? [
        { type: "text", text: req.prompt },
        ...req.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mime};base64,${i.data.toString("base64")}` } })),
      ]
    : req.prompt;
  const payload = JSON.stringify({
    model,
    messages: [
      { role: "system", content: req.system },
      { role: "user", content },
    ],
    temperature: 0.2,
    max_tokens: req.maxTokens,
    ...(json ? { response_format: { type: "json_object" } } : {}),
  });
  let res: { status: number; text: string };
  try {
    res = await slowPost(`${url}/v1/chat/completions`, { "content-type": "application/json" }, Buffer.from(payload), LOCAL_TIMEOUT_MS, engine.signal);
  } catch (err) {
    if (engine.signal?.aborted) throw new StoppedError();
    if ((err as Error).name === "TimeoutError") throw new Error(`${model} took longer than ${LOCAL_TIMEOUT_MS / 60_000} minutes`);
    throw new TransientError(`Can't reach ${host} (${networkReason(err)})`);
  }
  if (res.status < 200 || res.status > 299) {
    const detail = res.text.slice(0, 300);
    if (res.status === 404) throw new TransientError(`${host} has no model "${model}" (for Ollama: ollama pull ${model})`);
    if (res.status >= 500 || res.status === 429) throw new TransientError(`${host} answered ${res.status}: ${detail}`);
    throw new Error(`${model} refused the request: ${res.status} ${detail}`);
  }
  let body: { choices?: { message?: { content?: unknown } }[] };
  try {
    body = JSON.parse(res.text);
  } catch {
    throw new Error(`${host} answered with something other than JSON`);
  }
  const text = body.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error(`${host} returned no text`);
  return text;
}

// ------------------------------------------------------------------------ claude

const client = (engine: Extract<Engine, { kind: "claude" }>) =>
  new Anthropic({ apiKey: engine.apiKey, timeout: CLAUDE_TIMEOUT_MS, maxRetries: 2 });

type ImageType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

function claudeContent(req: ChatRequest): Anthropic.ContentBlockParam[] {
  return [
    ...(req.images ?? []).map((i): Anthropic.ImageBlockParam => ({
      type: "image",
      source: { type: "base64", media_type: i.mime as ImageType, data: i.data.toString("base64") },
    })),
    { type: "text", text: req.prompt },
  ];
}

async function claudeChat(engine: Extract<Engine, { kind: "claude" }>, req: ChatRequest): Promise<string> {
  const res = await claudeCall(engine, () =>
    client(engine).messages.create(
      {
        model: engine.model,
        max_tokens: 16_000,
        system: req.system,
        messages: [{ role: "user", content: claudeContent(req) }],
        // Summaries need little reasoning; low effort keeps them quick and cheap.
        output_config: { effort: "low" },
      },
      { signal: engine.signal },
    ),
  );
  return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
}

/**
 * Runs a request and turns the SDK's errors into ours: a person's key problems and bad
 * input fail this file, while overload and network trouble are worth retrying.
 */
async function claudeCall<T extends { stop_reason: string | null }>(engine: Extract<Engine, { kind: "claude" }>, call: () => Promise<T>): Promise<T> {
  if (engine.signal?.aborted) throw new StoppedError();
  let res: T;
  try {
    res = await call();
  } catch (err) {
    if (engine.signal?.aborted) throw new StoppedError();
    if (err instanceof Anthropic.AuthenticationError) throw new Error("Anthropic rejected your Claude API key. Update it in Settings.");
    if (err instanceof Anthropic.PermissionDeniedError) throw new Error(`Your Claude API key can't use ${engine.model}.`);
    if (err instanceof Anthropic.RateLimitError) throw new TransientError("Claude's rate limit or your spend limit was reached; try again later.");
    if (err instanceof Anthropic.BadRequestError) throw new Error(`Claude couldn't take this file: ${err.message}`);
    if (err instanceof Anthropic.APIConnectionError) throw new TransientError(`Can't reach Anthropic (${networkReason(err)})`);
    if (err instanceof Anthropic.InternalServerError) throw new TransientError("Claude is overloaded right now; try again shortly.");
    throw err;
  }
  if (res.stop_reason === "refusal") throw new Error("Claude declined to process this file.");
  return res;
}

/**
 * Strips what small models add around the answer: reasoning blocks, a "Here is a summary:"
 * opener, Markdown emphasis and headings, wrapping quotes. Readers see it as plain text.
 */
export function plainText(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .trim()
    .replace(/^(here(?:'s| is) (?:a |the )?[^\n:]{0,60}:|sure[,!][^\n]*\n)\s*/i, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^["“](.*)["”]$/s, "$1")
    .trim();
}
