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

  private pathFor(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid blob hash: ${hash}`);
    return path.join(this.root, hash.slice(0, 2), hash.slice(2, 4), hash);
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
