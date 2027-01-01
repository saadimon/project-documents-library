import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import { StoppedError, TransientError, networkReason } from "../lib/background.js";
import { slowPost } from "../lib/slow-post.js";
import type { Ctx } from "./context.js";

/**
 * Calls a language model for summaries, descriptions and form suggestions, through one of three
 * engines: the server's local model (any OpenAI-compatible chat server; Ollama by default),
 * a person's own Claude, or another hosted provider (OpenAI, DeepSeek, Qwen…; see
 * lib/llm-providers.ts), each with that person's API key. Everything sent is document content, so the
 * prompts keep it apart from the instructions, and output is shown as plain text, never markup.
 */

export type Engine = (
  | { kind: "local" }
  | { kind: "claude"; apiKey: string; model: string }
  /** A hosted provider speaking the OpenAI chat API at `url`; `name` is how people know it. */
  | { kind: "api"; provider: string; name: string; url: string; apiKey: string; model: string }
) & {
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
const HOSTED_TIMEOUT_MS = 5 * 60_000;

export interface Image {
  mime: string;
  data: Buffer;
}

export interface ChatRequest {
  system: string;
  prompt: string;
  images?: Image[];
  /** The answer's length: local models stop here. Hosted models are told the length in the prompt instead. */
  maxTokens: number;
  /**
   * Given the answer so far each time more of it arrives, for text shown while it is written.
   * A server that can't stream answers in one piece, and this is then never called.
   */
  onText?: (soFar: string) => void;
}

/** Whose model is at work, as shown while it runs: "the local model", "Mira's Claude", "Mira's DeepSeek". */
export const engineOwner = (engine: Engine, person: string) =>
  engine.kind === "local" ? "the local model" : `${person}'s ${engine.kind === "claude" ? "Claude" : engine.name}`;

/** Who wrote a result, as shown beside it. */
export function engineLabel(ctx: Ctx, engine: Engine, vision = false): string {
  if (engine.kind !== "local") return engine.model;
  return vision ? ctx.config.llm!.visionModel : ctx.config.llm!.model;
}

/**
 * How much text one request may carry. Small local models default to a 4,096-token context,
 * so their text goes in sections; Claude reads a whole long document at once. Other hosted
 * models vary, and count a Chinese character as about a token, so they get what fits a 32k context.
 */
export const sectionChars = (engine: Engine) => (engine.kind === "claude" ? 400_000 : engine.kind === "api" ? 30_000 : 8_000);

/**
 * One completion. Throws TransientError while the server is unreachable, overloaded or lacks
 * the model (the background queue pauses on those), StoppedError when the person stopped the
 * job, and Error when this input is the problem.
 */
export async function chat(ctx: Ctx, engine: Engine, req: ChatRequest): Promise<string> {
  return engine.kind === "claude" ? claudeChat(engine, req) : openAiChat(ctx, engine, req);
}

/** A completion that must match `schema`; every engine is asked for JSON. */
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
  const raw = await openAiChat(ctx, engine, req, true);
  let value: unknown;
  try {
    // Reasoning models may think aloud first, and some wrap the object in a code fence.
    value = JSON.parse(raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    throw new Error(`${engineLabel(ctx, engine)} didn't return JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${engineLabel(ctx, engine)} didn't return the expected fields`);
  return parsed.data;
}

// ------------------------------------------------- local and other hosted models

/** The OpenAI chat API: the local model server, or a hosted provider with the person's key. */
async function openAiChat(ctx: Ctx, engine: Exclude<Engine, { kind: "claude" }>, req: ChatRequest, json = false): Promise<string> {
  if (engine.signal?.aborted) throw new StoppedError();
  const hosted = engine.kind === "api";
  const base = hosted ? engine.url : `${ctx.config.llm!.url}/v1`;
  const model = hosted ? engine.model : req.images?.length ? ctx.config.llm!.visionModel : ctx.config.llm!.model;
  const host = hosted ? engine.name : new URL(base).host;
  const timeout = hosted ? HOSTED_TIMEOUT_MS : LOCAL_TIMEOUT_MS;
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
    // Hosted models differ on these (reasoning models refuse a temperature, and spend the
    // token limit on thinking), so they get their defaults and the length the prompt asks for.
    ...(hosted ? {} : { temperature: 0.2, max_tokens: req.maxTokens }),
    ...(json ? { response_format: { type: "json_object" } } : {}),
    ...(req.onText ? { stream: true } : {}),
  });
  // A streamed answer is server-sent events, each a "data:" line holding the next few characters.
  let streamed = "";
  let pending = "";
  const decoder = new TextDecoder();
  const onChunk = (chunk: Buffer) => {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop()!;
    const before = streamed.length;
    for (const line of lines) {
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      try {
        const delta = (JSON.parse(line.slice(5)) as { choices?: { delta?: { content?: unknown } }[] }).choices?.[0]?.delta?.content;
        if (typeof delta === "string") streamed += delta;
      } catch {
        // Not an event of ours: a server that answered in one piece is read below.
      }
    }
    if (streamed.length > before) req.onText!(streamed);
  };
  let res: { status: number; text: string };
  try {
    const headers = { "content-type": "application/json", ...(hosted ? { authorization: `Bearer ${engine.apiKey}` } : {}) };
    res = await slowPost(`${base}/chat/completions`, headers, Buffer.from(payload), timeout, engine.signal, req.onText ? onChunk : undefined);
  } catch (err) {
    if (engine.signal?.aborted) throw new StoppedError();
    if ((err as Error).name === "TimeoutError") throw new Error(`${model} took longer than ${timeout / 60_000} minutes`);
    throw new TransientError(`Can't reach ${host} (${networkReason(err)})`);
  }
  if (res.status < 200 || res.status > 299) {
    const detail = res.text.slice(0, 300);
    if (hosted && (res.status === 401 || res.status === 403)) throw new Error(`${host} rejected your API key, or it can't use ${model}. Update it in Settings.`);
    if (hosted && res.status === 404) throw new Error(`${host} has no model "${model}". Choose another in Settings.`);
    if (res.status === 404) throw new TransientError(`${host} has no model "${model}" (for Ollama: ollama pull ${model})`);
    if (res.status >= 500 || res.status === 429) throw new TransientError(`${host} answered ${res.status}: ${detail}`);
    throw new Error(`${model} refused the request: ${res.status} ${detail}`);
  }
  if (streamed) return streamed;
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
  const params = {
    model: engine.model,
    max_tokens: 16_000,
    system: req.system,
    messages: [{ role: "user" as const, content: claudeContent(req) }],
    // Summaries need little reasoning; low effort keeps them quick and cheap.
    output_config: { effort: "low" as const },
  };
  const { onText } = req;
  const res = await claudeCall(engine, () =>
    onText
      ? client(engine).messages.stream(params, { signal: engine.signal }).on("text", (_delta, soFar) => onText(soFar)).finalMessage()
      : client(engine).messages.create(params, { signal: engine.signal }),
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
