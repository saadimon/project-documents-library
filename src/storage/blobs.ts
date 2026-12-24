import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { sha256 } from "../lib/crypto.js";
import { tooLarge } from "../lib/errors.js";

/**
 * Content-addressed file store: each blob lives at blobs/<aa>/<bb>/<sha256>.
 * Identical content is stored once, and a blob is never modified after writing.
 */
export class BlobStore {
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, "blobs");
    fs.mkdirSync(path.join(this.root, "tmp"), { recursive: true });
  }

  /** Where a blob lives on disk. Backups use the same layout under blobs/. */
  pathFor(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid blob hash: ${hash}`);
    return path.join(this.root, hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  /** Every stored blob with its size. Skips the tmp directory and anything not named by a hash. */
  *list(): Generator<{ hash: string; size: number }> {
    for (const a of fs.readdirSync(this.root)) {
      if (!/^[a-f0-9]{2}$/.test(a)) continue;
      for (const b of fs.readdirSync(path.join(this.root, a))) {
        if (!/^[a-f0-9]{2}$/.test(b)) continue;
        const dir = path.join(this.root, a, b);
        for (const hash of fs.readdirSync(dir)) {
          if (/^[a-f0-9]{64}$/.test(hash)) yield { hash, size: fs.statSync(path.join(dir, hash)).size };
        }
      }
    }
  }

  /** Deletes a blob and any shard directories it leaves empty. */
  delete(hash: string): void {
    const file = this.pathFor(hash);
    fs.rmSync(file, { force: true });
    for (const dir of [path.dirname(file), path.dirname(path.dirname(file))]) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break; // not empty
      }
    }
  }

  /** Removes temp files left by writes that crashed before their rename. */
  sweepTmp(olderThanMs: number): number {
    const dir = path.join(this.root, "tmp");
    let removed = 0;
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (Date.now() - fs.statSync(file).mtimeMs > olderThanMs) {
        fs.rmSync(file, { force: true });
        removed++;
      }
    }
    return removed;
  }

  /** Stores data and returns its sha256. Writes atomically via a temp file and rename. */
  put(data: Uint8Array): string {
    const hash = sha256(data);
    const target = this.pathFor(hash);
    if (fs.existsSync(target)) return hash;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = path.join(this.root, "tmp", `${hash}.${randomBytes(6).toString("hex")}`);
    fs.writeFileSync(tmp, data, { flag: "wx" });
    fs.renameSync(tmp, target);
    return hash;
  }

  /**
   * Stores a stream without holding it in memory, hashing as it writes. Over maxBytes, the
   * partial file is removed and tooLarge thrown, so an oversized upload never lands.
   */
  async putStream(source: AsyncIterable<Uint8Array>, maxBytes: number): Promise<{ hash: string; size: number }> {
    const tmp = path.join(this.root, "tmp", `upload.${randomBytes(9).toString("hex")}`);
    const hasher = createHash("sha256");
    let size = 0;
    const out = fs.createWriteStream(tmp, { flags: "wx" });
    try {
      await pipeline(
        source,
        async function* (chunks: AsyncIterable<Uint8Array>) {
          for await (const chunk of chunks) {
            size += chunk.length;
            if (size > maxBytes) throw tooLarge(`The file is over the ${maxBytes}-byte limit`);
            hasher.update(chunk);
            yield chunk;
          }
        },
        out,
      );
      const hash = hasher.digest("hex");
      const target = this.pathFor(hash);
      if (fs.existsSync(target)) {
        fs.rmSync(tmp, { force: true });
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(tmp, target);
      }
      return { hash, size };
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  get(hash: string): Buffer {
    return fs.readFileSync(this.pathFor(hash));
  }

  /** The first bytes of a blob, for indexing text files that may be very large. */
  head(hash: string, maxBytes: number): Buffer {
    const fd = fs.openSync(this.pathFor(hash), "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      return buf.subarray(0, fs.readSync(fd, buf, 0, maxBytes, 0));
    } finally {
      fs.closeSync(fd);
    }
  }

  size(hash: string): number {
    return fs.statSync(this.pathFor(hash)).size;
  }

  has(hash: string): boolean {
    return fs.existsSync(this.pathFor(hash));
  }
}
