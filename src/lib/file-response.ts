import fs from "node:fs";
import { Readable } from "node:stream";

/**
 * Streams a file, honouring a single `Range: bytes=…` request so video and audio can seek
 * and large files never sit in memory. Multi-range requests get the whole file, which
 * the spec allows.
 */
export function fileResponse(file: string, range: string | undefined, headers: Record<string, string>): Response {
  const size = fs.statSync(file).size;
  const base = { ...headers, "Accept-Ranges": "bytes" };
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (m && (m[1] || m[2])) {
    // "bytes=-500" is the last 500 bytes; "bytes=500-" runs to the end.
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (!m[1]) end = size - 1;
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { ...base, "Content-Range": `bytes */${size}` } });
    }
    start = Math.max(0, start);
    return new Response(stream(file, start, end), {
      status: 206,
      headers: { ...base, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) },
    });
  }
  return new Response(size ? stream(file, 0, size - 1) : null, {
    headers: { ...base, "Content-Length": String(size) },
  });
}

function stream(file: string, start: number, end: number): ReadableStream {
  return Readable.toWeb(fs.createReadStream(file, { start, end })) as ReadableStream;
}
