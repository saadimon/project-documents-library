import { isTextual } from "../lib/document-types.js";
import type { Ctx } from "./context.js";
import { ensureText } from "./extract.js";
import { imageInput, videoFrames } from "./frames.js";
import { engineLabel, type Engine } from "./llm.js";
import { describeFrames, describeImage, storeDescription, type FileInfo } from "./summaries.js";
import { documentText, summaryRow } from "./text.js";

/**
 * What a model needs to work on any stored file: its text (or transcript, or OCR) and, for
 * images and videos, a description of what they show. Extracted text and image
 * descriptions are stored on the way, so the next reader finds them ready.
 */
export async function readForModel(
  ctx: Ctx,
  engine: Engine,
  f: FileInfo,
  step: (s: string) => void,
): Promise<{ text: string; shows: string }> {
  if (isTextual(f.mime)) return { text: documentText(ctx, f.type, f.mime, f.hash), shows: "" };
  if (/^(audio|video)\//.test(f.mime)) step("Transcribing the recording");
  const text = await ensureText(ctx, f.hash, f.mime);
  let shows = summaryRow(ctx, f.hash)?.description ?? "";
  if (shows) return { text, shows };
  const file = ctx.blobs.pathFor(f.hash);
  if (f.mime.startsWith("image/")) {
    step("Looking at the image");
    const image = await imageInput(file, f.mime);
    if (image) {
      shows = await describeImage(ctx, engine, image, text, f.name);
      storeDescription(ctx, f.hash, shows, engineLabel(ctx, engine, true));
    }
  } else if (f.mime.startsWith("video/")) {
    // Not stored: a row here would stop the summary of its transcript being written.
    step("Looking at the video");
    const frames = await videoFrames(file);
    if (frames.length) shows = await describeFrames(ctx, engine, frames, f.name);
  }
  return { text, shows };
}
