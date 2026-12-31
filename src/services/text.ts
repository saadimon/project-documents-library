import { one } from "../db/query.js";
import { extractionFor, isTextual, type DocumentType } from "../lib/document-types.js";
import type { Ctx } from "./context.js";

/** Most text read from one document, for indexing. */
export const TEXT_MAX_CHARS = 512 * 1024;

/**
 * The words a reader sees in an HTML or SVG page. Stylesheets, scripts and markup would
 * otherwise fill the index with tokens that carry no meaning and crowd out the text.
 */
export function visibleText(markup: string): string {
  return markup
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|br)\s*>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n");
}

export interface ExtractedRow {
  method: string;
  status: "done" | "failed";
  text: string;
  error: string | null;
  extracted_at: string;
}

export function extractedRow(ctx: Ctx, blobHash: string): ExtractedRow | undefined {
  return one<ExtractedRow>(ctx.db, "SELECT method, status, text, error, extracted_at FROM extracted_text WHERE blob_hash = ?", blobHash);
}

/**
 * A version's searchable text: the file itself when it is text, else whatever extraction
 * found in it (PDF text, OCR, a transcript). Empty while extraction is still pending.
 */
export function documentText(ctx: Ctx, type: DocumentType, mimeType: string, blobHash: string): string {
  if (isTextual(mimeType)) {
    // 4 bytes per character at most, so this always covers TEXT_MAX_CHARS.
    const text = ctx.blobs.head(blobHash, TEXT_MAX_CHARS * 4).toString("utf8").slice(0, TEXT_MAX_CHARS);
    return type === "html" || type === "svg" ? visibleText(text) : text;
  }
  if (!extractionFor(mimeType)) return "";
  const row = extractedRow(ctx, blobHash);
  return row?.status === "done" ? row.text.slice(0, TEXT_MAX_CHARS) : "";
}

export interface SummaryRow {
  status: "done" | "failed";
  summary: string;
  description: string;
  /** Who wrote it: a model, or the person's name when by_hand. */
  model: string;
  error: string | null;
  created_at: string;
  version_id: number | null;
  by_hand: number;
}

export function summaryRow(ctx: Ctx, blobHash: string): SummaryRow | undefined {
  return one<SummaryRow>(ctx.db, "SELECT status, summary, description, model, error, created_at, version_id, by_hand FROM summaries WHERE blob_hash = ?", blobHash);
}

/**
 * What search indexes for a version: a generated description and summary first, so a
 * photo or a recording is found by what it shows or says, then the document's own text.
 */
export function indexText(ctx: Ctx, type: DocumentType, mimeType: string, blobHash: string): string {
  const row = summaryRow(ctx, blobHash);
  const generated = row?.status === "done" ? [row.description, row.summary].filter(Boolean).join("\n\n") : "";
  const text = documentText(ctx, type, mimeType, blobHash);
  return generated && text ? `${generated}\n\n${text}` : generated || text;
}
