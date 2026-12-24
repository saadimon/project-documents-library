import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { MEDIA_DEMUXERS, detectTools, tool, withTempDir } from "./extract.js";
import type { Image } from "./llm.js";

/**
 * Pictures for a model to look at: an image file made small, or frames spread across a
 * video. ffmpeg reads every format we accept and never follows playlists (see MEDIA_DEMUXERS).
 */

const run$ = promisify(execFile);
const IMAGE_DEMUXERS = "png_pipe,jpeg_pipe,webp_pipe,gif,tiff_pipe,bmp_pipe";
const VIDEO_FRAMES = 6;

/**
 * An image as a JPEG at most 1,024 pixels wide, which every model takes and keeps requests
 * small. Without ffmpeg, PNG and JPEG files are sent as they are.
 */
export async function imageInput(file: string, mime: string): Promise<Image | null> {
  if (!detectTools().ffmpeg) {
    if (!["image/png", "image/jpeg"].includes(mime) || fs.statSync(file).size > 20 * 1024 * 1024) return null;
    return { mime, data: fs.readFileSync(file) };
  }
  return withTempDir(async (dir) => {
    const out = path.join(dir, "image.jpg");
    await tool(
      "ffmpeg",
      ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-format_whitelist", IMAGE_DEMUXERS,
        "-i", file, "-frames:v", "1", "-vf", "scale='min(1024,iw)':-2", "-q:v", "3", out],
      60_000,
    );
    return { mime: "image/jpeg", data: fs.readFileSync(out) };
  });
}

/** Seconds, from the header ffmpeg prints about its input; null when it doesn't know. */
async function duration(file: string): Promise<number | null> {
  const stderr = await run$(
    "ffmpeg",
    ["-nostdin", "-hide_banner", "-protocol_whitelist", "file", "-format_whitelist", MEDIA_DEMUXERS, "-i", file],
    { timeout: 60_000 },
  ).then(
    (r) => r.stderr,
    (err: { stderr?: string }) => err.stderr ?? "", // no output file given, so ffmpeg always "fails" here
  );
  const m = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(stderr);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

export interface Frame {
  at: number;
  image: Image;
}

/** Frames spread across a video, with their times; none for a recording with no picture. */
export async function videoFrames(file: string): Promise<Frame[]> {
  if (!detectTools().ffmpeg) return [];
  const length = await duration(file);
  const times = length ? Array.from({ length: VIDEO_FRAMES }, (_, i) => (length * (i + 0.5)) / VIDEO_FRAMES) : [0];
  return withTempDir(async (dir) => {
    const frames: Frame[] = [];
    for (const [i, at] of times.entries()) {
      const out = path.join(dir, `frame${i}.jpg`);
      try {
        await tool(
          "ffmpeg",
          ["-nostdin", "-hide_banner", "-loglevel", "error", "-ss", at.toFixed(2), "-protocol_whitelist", "file",
            "-format_whitelist", MEDIA_DEMUXERS, "-i", file, "-frames:v", "1", "-vf", "scale='min(768,iw)':-2", "-q:v", "4", out],
          120_000,
        );
      } catch {
        continue; // an audio-only file, or a frame past a damaged stretch
      }
      if (fs.existsSync(out)) frames.push({ at, image: { mime: "image/jpeg", data: fs.readFileSync(out) } });
    }
    return frames;
  });
}

export const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
