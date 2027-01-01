import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

/**
 * A POST to a model server that may take many minutes to answer: a local model on a CPU, with
 * requests queued behind each other, or a long recording being transcribed. fetch gives up when
 * the response headers take more than five minutes, whatever its signal allows, and only the
 * undici package can change that; node:http waits as long as `timeoutMs`. Aborting `signal`
 * drops the connection, which is also what tells a local model server to stop generating.
 * `onChunk` is handed each piece of a successful answer as it arrives, for answers that stream.
 */
export function slowPost(
  url: string,
  headers: Record<string, string>,
  body: Buffer | Readable,
  timeoutMs: number,
  signal?: AbortSignal,
  onChunk?: (chunk: Buffer) => void,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    // No agent: the shared one would keep these sockets for reuse under its own short timeout.
    const req = (target.protocol === "https:" ? https : http).request(target, { method: "POST", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) <= 299;
      res.on("data", (c: Buffer) => {
        chunks.push(c);
        if (ok) onChunk?.(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    const timer = setTimeout(() => {
      const err = new Error(`No answer within ${Math.round(timeoutMs / 60_000)} minutes`);
      err.name = "TimeoutError";
      req.destroy(err);
    }, timeoutMs);
    const abort = () => req.destroy(new Error("Stopped"));
    signal?.addEventListener("abort", abort, { once: true });
    req.on("error", reject);
    req.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
    if (Buffer.isBuffer(body)) req.end(body);
    else body.on("error", (err) => req.destroy(err)).pipe(req);
  });
}
