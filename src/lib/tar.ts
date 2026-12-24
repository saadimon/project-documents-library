import fs from "node:fs";
import { Readable } from "node:stream";
import { createGzip } from "node:zlib";

/**
 * A minimal streaming ustar writer, enough to produce backups any `tar -xzf` can
 * extract. Node has no built-in tar, and this is far smaller than a dependency.
 */
export type TarEntry = { name: string; mode?: number; mtime?: Date } & ({ data: Buffer } | { file: string });

const BLOCK = 512;

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: string, size: number, mode: number, mtime: Date): Buffer {
  // ustar splits long paths into prefix (155) + name (100); our paths stay short.
  if (Buffer.byteLength(name) > 100) throw new Error(`Path too long for the archive: ${name}`);
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, "utf8");
  h.write(octal(mode, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii"); // uid
  h.write(octal(0, 8), 116, "ascii"); // gid
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(Math.floor(mtime.getTime() / 1000), 12), 136, "ascii");
  h.write("        ", 148, "ascii"); // checksum is computed with this field as spaces
  h.write("0", 156, "ascii"); // regular file
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}

async function* blocks(entries: AsyncIterable<TarEntry> | Iterable<TarEntry>): AsyncGenerator<Buffer> {
  for await (const e of entries) {
    const mtime = e.mtime ?? new Date();
    const mode = e.mode ?? 0o644;
    let size: number;
    if ("data" in e) {
      size = e.data.length;
      yield header(e.name, size, mode, mtime);
      yield e.data;
    } else {
      size = fs.statSync(e.file).size;
      yield header(e.name, size, mode, mtime);
      let written = 0;
      for await (const chunk of fs.createReadStream(e.file) as AsyncIterable<Buffer>) {
        written += chunk.length;
        yield chunk;
      }
      // Blobs and the snapshot are immutable, so this only fires on outside tampering.
      if (written !== size) throw new Error(`${e.file} changed while it was being archived`);
    }
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;
    if (pad) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(BLOCK * 2); // end-of-archive marker
}

/** Streams entries as a gzipped tar. Destroying the stream stops reading files. */
export function tarGz(entries: AsyncIterable<TarEntry> | Iterable<TarEntry>): Readable {
  const source = Readable.from(blocks(entries));
  const gzip = createGzip();
  source.on("error", (err) => gzip.destroy(err));
  gzip.on("close", () => source.destroy());
  return source.pipe(gzip);
}
