/**
 * Semantic search: embeddings of artifact text from an OpenAI-compatible server
 * (Ollama in the default setup), stored in SQLite and compared in memory.
 *
 * Indexing never blocks a request. Saving an artifact bumps its updated_at; a loop
 * in this process (startEmbeddingIndexer) notices, embeds it and stores the chunks.
 * If the embeddings server is down, the queue waits and search stays keyword-only.
 *
 * Revisit when (CLAUDE.md rule 4): past roughly 50,000 chunks, brute-force cosine in
 * JavaScript gets slow; move the vectors into the sqlite-vec extension then.
 */
import { now, transaction } from "../db/index.js";
import { all, one, run, type Param } from "../db/query.js";
import { isTextual } from "../lib/artifact-types.js";
import type { ArtifactRow, VersionRow } from "./artifacts.js";
import type { Ctx } from "./context.js";

const CHUNK_CHARS = 1500;
const CHUNK_OVERLAP = 200;
/** Bounds the work per artifact; later text is still found by keyword search. */
const MAX_CHUNKS = 32;
const BATCH_ARTIFACTS = 8;
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Some models were trained with task prefixes and rank noticeably worse without them.
 * Keyed by model name without its tag (":latest", ":v1.5").
 */
const PREFIXES: Record<string, { document: string; query: string }> = {
  "nomic-embed-text": { document: "search_document: ", query: "search_query: " },
  "mxbai-embed-large": { document: "", query: "Represent this sentence for searching relevant passages: " },
};

/**
 * Cosine similarity below which a chunk is not "related" at all. Scores are model-specific:
 * without a floor, any query (even gibberish) would return the nearest artifacts. nomic-embed-text
 * crowds everything into a narrow band: measured, true matches scored 0.55-0.61 and unrelated
 * pairs up to ~0.54, so its floor sits just above the noise.
 */
const MIN_SIMILARITY: Record<string, number> = { "nomic-embed-text": 0.55 };
const DEFAULT_MIN_SIMILARITY = 0.5;

export const embeddingsEnabled = (ctx: Ctx) => ctx.config.embeddings !== null;

export function minSimilarity(ctx: Ctx): number {
  return MIN_SIMILARITY[ctx.config.embeddings!.model.split(":")[0]!] ?? DEFAULT_MIN_SIMILARITY;
}

function prefixFor(model: string, kind: "document" | "query"): string {
  return PREFIXES[model.split(":")[0]!]?.[kind] ?? "";
}

/** Calls POST {url}/v1/embeddings and returns unit-length vectors, in input order. */
export async function embed(ctx: Ctx, inputs: string[], kind: "document" | "query"): Promise<Float32Array[]> {
  const { url, model } = ctx.config.embeddings!;
  const prefix = prefixFor(model, kind);
  const res = await fetch(`${url}/v1/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: inputs.map((t) => prefix + t) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((err: unknown) => {
    throw new Error(`Can't reach ${new URL(url).host} (${networkReason(err)})`);
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`Embeddings server answered ${res.status}: ${detail}`);
  }
  const body = (await res.json()) as { data: { index: number; embedding: number[] }[] };
  if (!Array.isArray(body.data) || body.data.length !== inputs.length) throw new Error("Embeddings server returned an unexpected response");
  return [...body.data].sort((a, b) => a.index - b.index).map((d) => normalize(d.embedding));
}

/** fetch only says "fetch failed"; the useful code (ECONNREFUSED, ENOTFOUND…) is nested in its cause. */
function networkReason(err: unknown): string {
  let e = err as { name?: string; code?: string; cause?: unknown; errors?: unknown[] } | undefined;
  while (e) {
    if (e.code) return e.code;
    if (e.name === "TimeoutError") return "timed out";
    e = (e.errors?.[0] ?? e.cause) as typeof e;
  }
  return (err as Error).message;
}

function normalize(v: number[]): Float32Array {
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Float32Array.from(v, (x) => x / norm);
}

const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/**
 * Splits text into overlapping windows, preferring to break at a blank line or newline.
 * Each chunk starts with the title, so a chunk deep in a file still carries its subject.
 */
/**
 * The words a reader sees in an HTML or SVG page. Stylesheets, scripts and markup would
 * otherwise fill passages with tokens that carry no meaning and crowd out the text.
 */
function visibleText(markup: string): string {
  return markup
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|br)\s*>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n");
}

export function chunkText(title: string, description: string, content: string): string[] {
  const head = [title, description].filter(Boolean).join("\n");
  const body = content.replace(/\r\n/g, "\n").trim();
  if (!body) return [head];
  const chunks: string[] = [];
  let start = 0;
  while (start < body.length && chunks.length < MAX_CHUNKS) {
    let end = Math.min(start + CHUNK_CHARS, body.length);
    if (end < body.length) {
      // End at a paragraph break if there is one in the second half, else a line break, else a space.
      const window = body.slice(start + CHUNK_CHARS / 2, end);
      const cut = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find((i) => i > 0);
      if (cut !== undefined) end = start + CHUNK_CHARS / 2 + cut;
    }
    chunks.push(`${head}\n\n${body.slice(start, end).trim()}`);
    if (end >= body.length) break;
    // Overlap the next chunk, starting at a word boundary so snippets don't open mid-word.
    const from = end - CHUNK_OVERLAP;
    const space = body.slice(from, end).search(/\s/);
    start = Math.max(space >= 0 ? from + space + 1 : from, start + 1);
  }
  return chunks;
}

const PENDING_SQL = `FROM artifacts a LEFT JOIN embedding_state e ON e.artifact_id = a.id
  WHERE a.deleted_at IS NULL AND (e.artifact_id IS NULL OR e.model != ? OR e.source != a.updated_at)`;

/** Embeds up to one batch of new or changed artifacts. Returns how many it indexed. */
export async function indexPending(ctx: Ctx): Promise<number> {
  const { model } = ctx.config.embeddings!;
  const pending = all<ArtifactRow>(ctx.db, `SELECT a.* ${PENDING_SQL} ORDER BY a.updated_at DESC LIMIT ?`, model, BATCH_ARTIFACTS);
  for (const a of pending) {
    const v = one<VersionRow>(ctx.db, "SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?", a.id, a.latest_version);
    const raw = v && isTextual(v.mime_type) ? ctx.blobs.get(v.blob_hash).toString("utf8") : "";
    const chunks = chunkText(a.title, a.description, a.type === "html" || a.type === "svg" ? visibleText(raw) : raw);
    const vectors = await embed(ctx, chunks, "document");
    // The artifact may have changed while we waited; the stored source then won't
    // match its updated_at, and the next pass embeds it again.
    transaction(ctx.db, () => {
      run(ctx.db, "DELETE FROM artifact_chunks WHERE artifact_id = ?", a.id);
      chunks.forEach((text, i) =>
        run(ctx.db, "INSERT INTO artifact_chunks (artifact_id, chunk, text, embedding) VALUES (?, ?, ?, ?)", a.id, i, text, toBlob(vectors[i]!)),
      );
      run(
        ctx.db,
        `INSERT INTO embedding_state (artifact_id, model, source, embedded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (artifact_id) DO UPDATE SET model = excluded.model, source = excluded.source, embedded_at = excluded.embedded_at`,
        a.id,
        model,
        a.updated_at,
        now(),
      );
    });
  }
  return pending.length;
}

let lastError: { message: string; at: string } | null = null;

/** For Admin → System. */
export function embeddingStatus(ctx: Ctx) {
  if (!ctx.config.embeddings) return { enabled: false as const };
  const { model, url } = ctx.config.embeddings;
  const count = (sql: string, ...params: Param[]) => one<{ n: number }>(ctx.db, sql, ...params)!.n;
  return {
    enabled: true as const,
    model,
    server: new URL(url).host,
    indexed: count("SELECT COUNT(*) AS n FROM embedding_state e JOIN artifacts a ON a.id = e.artifact_id WHERE a.deleted_at IS NULL AND e.model = ?", model),
    pending: count(`SELECT COUNT(*) AS n ${PENDING_SQL}`, model),
    chunks: count("SELECT COUNT(*) AS n FROM artifact_chunks c JOIN embedding_state e ON e.artifact_id = c.artifact_id WHERE e.model = ?", model),
    lastError,
  };
}

/**
 * Runs indexPending in the background: quickly while there is a backlog, every few
 * seconds when idle, and backing off up to five minutes while the server is unreachable.
 */
export function startEmbeddingIndexer(ctx: Ctx): () => void {
  const IDLE_MS = 5_000;
  let delay = IDLE_MS;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const tick = async () => {
    try {
      const done = await indexPending(ctx);
      if (lastError) console.log("Embeddings server reachable again; indexing resumed");
      lastError = null;
      delay = done > 0 ? 0 : IDLE_MS;
    } catch (err) {
      const message = (err as Error).message;
      if (!lastError) console.warn(`Semantic indexing paused: ${message}`);
      lastError = { message, at: now() };
      delay = Math.min(Math.max(delay * 2, 15_000), 5 * 60_000);
    }
    if (!stopped) timer = setTimeout(tick, delay);
  };
  timer = setTimeout(tick, 1_000);
  timer.unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export interface VectorHit {
  artifactId: string;
  score: number;
  text: string;
}

/**
 * The best-matching chunk per artifact, among artifacts the caller's filters allow.
 * `where`/`params` are the visibility and filter conditions from search.ts, over a and p.
 */
export function vectorSearch(ctx: Ctx, query: Float32Array, where: string[], params: Param[], minScore: number, limit: number): VectorHit[] {
  const { model } = ctx.config.embeddings!;
  const rows = all<{ artifact_id: string; text: string; embedding: Uint8Array }>(
    ctx.db,
    `SELECT c.artifact_id, c.text, c.embedding
     FROM artifact_chunks c
     JOIN embedding_state e ON e.artifact_id = c.artifact_id AND e.model = ?
     JOIN artifacts a ON a.id = c.artifact_id
     JOIN projects p ON p.id = a.project_id
     WHERE ${where.join(" AND ")}`,
    model,
    ...params,
  );
  const best = new Map<string, VectorHit>();
  for (const r of rows) {
    const v = fromBlob(r.embedding);
    if (v.length !== query.length) continue;
    let score = 0;
    for (let i = 0; i < v.length; i++) score += v[i]! * query[i]!;
    const prev = best.get(r.artifact_id);
    if (score >= minScore && (!prev || score > prev.score)) best.set(r.artifact_id, { artifactId: r.artifact_id, score, text: r.text });
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
