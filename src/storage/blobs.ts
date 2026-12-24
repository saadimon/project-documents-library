import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { sha256 } from "../lib/crypto.js";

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

  get(hash: string): Buffer {
    return fs.readFileSync(this.pathFor(hash));
  }

  has(hash: string): boolean {
    return fs.existsSync(this.pathFor(hash));
  }
}
