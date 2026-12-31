import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { now, transaction } from "../db/index.js";
import { all, one, run, type Param } from "../db/query.js";
import { OFFICE_MIME_TYPES, extractionFor, isTextual, type Extraction } from "../lib/document-types.js";
import { TransientError, networkReason, startWorker, type Worker } from "../lib/background.js";
import { officeText } from "../lib/office.js";
import { slowPost } from "../lib/slow-post.js";
import { fileChanged } from "./live.js";
import type { DocumentRow } from "./documents.js";
import type { Ctx } from "./context.js";
import { reindexFile } from "./search.js";
import { extractedRow } from "./text.js";

/**
 * Reads the text out of binary documents so search can find them: a PDF's text layer
 * (pdftotext, with Tesseract OCR for scanned PDFs), Office XML (built in), Tesseract OCR
 * on images, and transcripts of audio and video (ffmpeg, then a Whisper server).
 *
 * It runs in the background, one file at a time per lane, so a long recording never holds
 * up the PDFs behind it. Results are keyed by blob, so a file is read once however many
 * versions hold it. The external tools are optional: whatever is missing is skipped, and
 * Admin → System says so. Rule 1's breakpoint applies if this ever slows requests.
 */

const run$ = promisify(execFile);

/** Below this many non-space characters, a PDF has no real text layer: it is a scan. */
const SCANNED_PDF_CHARS = 100;
/** Pages OCRed per scanned PDF. Each takes a few seconds. */
const MAX_OCR_PAGES = 50;
const MAX_ERROR_CHARS = 500;

/**
 * Demuxers ffmpeg may use on an upload. Without this list a "video" could be an HLS or
 * concat playlist naming other files on the server (the secret key, the database), which
 * ffmpeg would read and the transcript would leak.
 */
export const MEDIA_DEMUXERS =
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpegts,mpeg,mp3,aac,wav,w64,flac,ogg,aiff,caf,amr";

interface Tools {
  pdftotext: boolean;
  pdftoppm: boolean;
  tesseract: boolean;
  ffmpeg: boolean;
}

let tools: Tools | null = null;

/** Which helper programs are installed. Checked once; the Docker image ships all of them. */
export function detectTools(): Tools {
  const has = (cmd: string, arg: string) => {
    const r = spawnSync(cmd, [arg], { stdio: "ignore", timeout: 10_000 });
    return !r.error && r.status === 0;
  };
  tools ??= {
    pdftotext: has("pdftotext", "-v"),
    pdftoppm: has("pdftoppm", "-v"),
    tesseract: has("tesseract", "--version"),
    ffmpeg: has("ffmpeg", "-version"),
  };
  return tools;
}

/** Whether this server can extract text of a kind right now. */
export function canExtract(ctx: Ctx, kind: Extraction): boolean {
  const t = detectTools();
  switch (kind) {
    case "pdf":
      return t.pdftotext;
    case "office":
      return true;
    case "ocr":
      return t.tesseract;
    case "transcript":
      return t.ffmpeg && ctx.config.transcription !== null;
  }
}

export async function tool(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await run$(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, killSignal: "SIGKILL" });
    return stdout;
  } catch (err) {
    const e = err as { killed?: boolean; stderr?: string; message: string };
    if (e.killed) throw new Error(`${cmd} took longer than ${Math.round(timeoutMs / 1000)}s`);
    const detail = (e.stderr || e.message)
      .replace(/\[\w+ @ 0x[0-9a-f]+\] /g, "") // ffmpeg's "[demuxer @ address]" prefixes
      .replace(/\S*\/blobs\/\S+?(?=[:\s]|$)/g, "the file") // server paths mean nothing to readers
      .trim();
    if (/Format not on whitelist/.test(detail)) throw new Error("This isn't an audio or video format the server can read");
    throw new Error(`${cmd} failed: ${detail.split("\n").slice(-3).join(" ")}`);
  }
}

export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdl-extract-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ocrImage = (file: string) => tool("tesseract", [file, "stdout"], 120_000);

async function pdfText(file: string): Promise<{ text: string; method: Extraction }> {
  const text = (await tool("pdftotext", ["-enc", "UTF-8", "-q", file, "-"], 120_000)).replace(/\f/g, "\n\n");
  const t = detectTools();
  if (text.replace(/\s/g, "").length >= SCANNED_PDF_CHARS || !t.pdftoppm || !t.tesseract) return { text, method: "pdf" };
  // A scan: render the pages and read them with OCR.
  const ocr = await withTempDir(async (dir) => {
    await tool("pdftoppm", ["-r", "200", "-gray", "-png", "-l", String(MAX_OCR_PAGES), file, path.join(dir, "page")], 600_000);
    const pages = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
    const out: string[] = [];
    for (const page of pages) out.push(await ocrImage(path.join(dir, page)));
    return out.join("\n\n");
  });
  return { text: ocr, method: "ocr" };
}

async function transcribe(ctx: Ctx, file: string): Promise<string> {
  const { url, model } = ctx.config.transcription!;
  return withTempDir(async (dir) => {
    // 16 kHz mono WAV is what Whisper models take, and every Whisper server accepts it.
    const wav = path.join(dir, "audio.wav");
    await tool(
      "ffmpeg",
      ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-format_whitelist", MEDIA_DEMUXERS,
        "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", wav],
      60 * 60_000,
    ).catch((err: Error) => {
      throw new Error(/does not contain any stream|matches no streams/i.test(err.message) ? "The file has no audio track" : err.message);
    });
    // Multipart by hand, streaming the WAV from disk: an hour of audio is over 100 MB.
    const boundary = `pdl-${randomBytes(12).toString("hex")}`;
    const field = (name: string, value: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const head = Buffer.from(
      field("model", model) + field("response_format", "json") +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const length = head.length + fs.statSync(wav).size + tail.length;
    const stream = Readable.from((async function* () {
      yield head;
      yield* fs.createReadStream(wav);
      yield tail;
    })());
    let res: { status: number; text: string };
    try {
      res = await slowPost(
        url,
        { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(length) },
        stream,
        6 * 60 * 60_000,
      );
    } catch (err) {
      throw new TransientError(`Can't reach ${new URL(url).host} (${networkReason(err)})`);
    }
    if (res.status >= 500 || res.status === 429) throw new TransientError(`${new URL(url).host} answered ${res.status}`);
    if (res.status < 200 || res.status > 299) throw new Error(`Transcription failed: ${res.status} ${res.text.slice(0, 200)}`);
    let body: { text?: unknown };
    try {
      body = JSON.parse(res.text);
    } catch {
      throw new Error("The transcription server answered with something other than JSON");
    }
    if (typeof body.text !== "string") throw new Error("The transcription server returned no text");
    return body.text.trim();
  });
}

async function extract(ctx: Ctx, kind: Extraction, file: string): Promise<{ text: string; method: string }> {
  switch (kind) {
    case "pdf":
      return pdfText(file);
    case "office":
      return { text: officeText(file), method: "office" };
    case "ocr":
      return { text: await ocrImage(file), method: "ocr" };
    case "transcript":
      return { text: await transcribe(ctx, file), method: "transcript" };
  }
}

// ----------------------------------------------------------------------------- queue

/** Two lanes: recordings can take as long as they last, everything else takes seconds. */
const LANES: Record<"media" | "documents", Extraction[]> = {
  media: ["transcript"],
  documents: ["pdf", "office", "ocr"],
};
type Lane = keyof typeof LANES;

/** SQL matching the MIME types of the given kinds, over v (document_versions). */
export function mimeCondition(kinds: Extraction[]): { sql: string; params: Param[] } {
  const parts: string[] = [];
  const params: Param[] = [];
  for (const kind of kinds) {
    if (kind === "pdf") parts.push("v.mime_type = 'application/pdf'");
    if (kind === "office") {
      parts.push(`v.mime_type IN (${[...OFFICE_MIME_TYPES].map(() => "?").join(", ")})`);
      params.push(...OFFICE_MIME_TYPES);
    }
    if (kind === "ocr") parts.push("v.mime_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/tiff', 'image/bmp')");
    if (kind === "transcript") parts.push("(v.mime_type LIKE 'audio/%' OR v.mime_type LIKE 'video/%')");
  }
  return { sql: parts.length ? `(${parts.join(" OR ")})` : "0", params };
}

/** Latest versions of live documents whose text hasn't been read yet. */
const PENDING_FROM = `FROM documents d
  JOIN document_versions v ON v.document_id = d.id AND v.version = d.latest_version
  LEFT JOIN extracted_text x ON x.blob_hash = v.blob_hash
  WHERE d.deleted_at IS NULL AND x.blob_hash IS NULL`;

function pendingCount(ctx: Ctx, kinds: Extraction[]): number {
  const cond = mimeCondition(kinds);
  return one<{ n: number }>(ctx.db, `SELECT COUNT(DISTINCT v.blob_hash) AS n ${PENDING_FROM} AND ${cond.sql}`, ...cond.params)!.n;
}

function store(ctx: Ctx, hash: string, row: { method: string; status: "done" | "failed"; text: string; error: string | null }) {
  transaction(ctx.db, () => {
    run(
      ctx.db,
      `INSERT INTO extracted_text (blob_hash, method, status, text, error, extracted_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (blob_hash) DO UPDATE SET method = excluded.method, status = excluded.status, text = excluded.text,
         error = excluded.error, extracted_at = excluded.extracted_at`,
      hash,
      row.method,
      row.status,
      row.text,
      row.error,
      now(),
    );
    // A summary written before this text existed (its tool was missing then) is out of date.
    run(ctx.db, "DELETE FROM summaries WHERE blob_hash = ?", hash);
    reindexFile(ctx, hash);
  });
  fileChanged(ctx, hash);
}

/** Reads the text of one pending file in this lane. Returns false when there was nothing to do. */
export async function extractNext(ctx: Ctx, lane: Lane): Promise<boolean> {
  const kinds = LANES[lane].filter((k) => canExtract(ctx, k));
  if (!kinds.length) return false;
  const cond = mimeCondition(kinds);
  const next = one<{ blob_hash: string; mime_type: string }>(
    ctx.db,
    `SELECT v.blob_hash, v.mime_type ${PENDING_FROM} AND ${cond.sql} ORDER BY d.updated_at DESC LIMIT 1`,
    ...cond.params,
  );
  if (!next) return false;
  const kind = extractionFor(next.mime_type)!;
  try {
    const { text, method } = await extract(ctx, kind, ctx.blobs.pathFor(next.blob_hash));
    store(ctx, next.blob_hash, { method, status: "done", text, error: null });
  } catch (err) {
    if (err instanceof TransientError) throw err;
    store(ctx, next.blob_hash, { method: kind, status: "failed", text: "", error: (err as Error).message.slice(0, MAX_ERROR_CHARS) });
  }
  return true;
}

/**
 * A file's text now, for form autofill: read by the same tools and stored the same way as in
 * the background, so the queue never reads this file again. Empty when there is none to read.
 */
export async function ensureText(ctx: Ctx, hash: string, mime: string): Promise<string> {
  const kind = extractionFor(mime);
  if (!kind) return "";
  const known = extractedRow(ctx, hash);
  if (known) return known.status === "done" ? known.text : "";
  if (!canExtract(ctx, kind)) return "";
  try {
    const { text, method } = await extract(ctx, kind, ctx.blobs.pathFor(hash));
    store(ctx, hash, { method, status: "done", text, error: null });
    return text;
  } catch (err) {
    if (err instanceof TransientError) throw err;
    store(ctx, hash, { method: kind, status: "failed", text: "", error: (err as Error).message.slice(0, MAX_ERROR_CHARS) });
    return "";
  }
}

let media: Worker | null = null;

/** Runs both lanes in the background; the media lane pauses while the Whisper server is unreachable. */
export function startExtractor(ctx: Ctx): () => void {
  media = startWorker("Transcription", () => extractNext(ctx, "media"));
  const documents = startWorker("Text extraction", () => extractNext(ctx, "documents"));
  return () => {
    media?.stop();
    documents.stop();
  };
}

/** For Admin → System. */
export function extractionStatus(ctx: Ctx) {
  const t = detectTools();
  const count = (status: string) => one<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM extracted_text WHERE status = ?", status)!.n;
  const enabled = (Object.values(LANES).flat() as Extraction[]).filter((k) => canExtract(ctx, k));
  const disabled = (Object.values(LANES).flat() as Extraction[]).filter((k) => !canExtract(ctx, k));
  return {
    pdf: t.pdftotext,
    scannedPdf: t.pdftotext && t.pdftoppm && t.tesseract,
    ocr: t.tesseract,
    transcription: ctx.config.transcription
      ? { server: new URL(ctx.config.transcription.url).host, model: ctx.config.transcription.model, ffmpeg: t.ffmpeg }
      : null,
    done: count("done"),
    failed: count("failed"),
    pending: pendingCount(ctx, enabled),
    /** Files waiting for a tool this server doesn't have. */
    waiting: pendingCount(ctx, disabled),
    lastError: media?.lastError ?? null,
  };
}

// --------------------------------------------------------------------- per document

export type TextState =
  | { state: "text" }
  | { state: "none" }
  | { state: "pending"; kind: Extraction }
  | { state: "unavailable"; kind: Extraction }
  | { state: "done"; kind: Extraction; method: string; text: string; extractedAt: string }
  | { state: "failed"; kind: Extraction; method: string; error: string };

/** What a version's extracted text looks like, for the document page and MCP. */
export function textState(ctx: Ctx, mimeType: string, blobHash: string): TextState {
  if (isTextual(mimeType)) return { state: "text" };
  const kind = extractionFor(mimeType);
  if (!kind) return { state: "none" };
  const row = extractedRow(ctx, blobHash);
  if (row?.status === "done") return { state: "done", kind, method: row.method, text: row.text, extractedAt: row.extracted_at };
  if (row) return { state: "failed", kind, method: row.method, error: row.error ?? "Unknown error" };
  return canExtract(ctx, kind) ? { state: "pending", kind } : { state: "unavailable", kind };
}

