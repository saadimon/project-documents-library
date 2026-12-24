import fs from "node:fs";
import { inflateRawSync } from "node:zlib";

/**
 * Text from Office Open XML (.docx, .xlsx, .pptx) and OpenDocument (.odt, .ods, .odp) files.
 * Both are zip archives of XML, so a small zip reader and tag stripping cover them without
 * a dependency. Only the entries that hold text are read, so decks full of media stay cheap.
 */

/** Per entry, against zip bombs: a few MB of XML inflates to far less than this. */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;

interface Entry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const n = fs.readSync(fd, buf, 0, length, position);
  return buf.subarray(0, n);
}

/** The central directory: every entry's name and where its data lives. */
function listEntries(fd: number, size: number): Entry[] {
  // The end-of-central-directory record sits in the last 22 bytes plus up to 64 KB of comment.
  const tailLength = Math.min(size, 22 + 65535);
  const tail = readAt(fd, size - tailLength, tailLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip archive");
  const count = tail.readUInt16LE(eocd + 10);
  const dirSize = tail.readUInt32LE(eocd + 12);
  const dirOffset = tail.readUInt32LE(eocd + 16);
  const dir = readAt(fd, dirOffset, dirSize);
  const entries: Entry[] = [];
  for (let p = 0, i = 0; i < count && p + 46 <= dir.length; i++) {
    if (dir.readUInt32LE(p) !== 0x02014b50) throw new Error("Corrupt zip directory");
    const nameLength = dir.readUInt16LE(p + 28);
    entries.push({
      method: dir.readUInt16LE(p + 10),
      compressedSize: dir.readUInt32LE(p + 20),
      localOffset: dir.readUInt32LE(p + 42),
      name: dir.toString("utf8", p + 46, p + 46 + nameLength),
    });
    p += 46 + nameLength + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
  }
  return entries;
}

function readEntry(fd: number, e: Entry): string {
  const header = readAt(fd, e.localOffset, 30);
  if (header.readUInt32LE(0) !== 0x04034b50) throw new Error("Corrupt zip entry");
  const start = e.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  const raw = readAt(fd, start, e.compressedSize);
  if (e.method === 0) return raw.toString("utf8");
  if (e.method === 8) return inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES }).toString("utf8");
  throw new Error(`Unsupported zip compression method ${e.method}`);
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[code.toLowerCase()] ?? m;
  });
}

/** Text in an XML part: line breaks after each paragraph-like element, tabs kept, tags dropped. */
function xmlText(xml: string, paragraph: RegExp): string {
  return decodeEntities(
    xml
      .replace(paragraph, "\n")
      .replace(/<(w:tab|text:tab)\b[^>]*\/>/g, "\t")
      .replace(/<(w:br|a:br|text:line-break)\b[^>]*\/>/g, "\n")
      .replace(/<text:s\b[^>]*\/>/g, " ")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const byNumber = (re: RegExp) => (a: Entry, b: Entry) => Number(re.exec(a.name)?.[1]) - Number(re.exec(b.name)?.[1]);

export function officeText(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const entries = listEntries(fd, fs.fstatSync(fd).size);
    const find = (name: string) => entries.find((e) => e.name === name);
    const read = (e: Entry | undefined) => (e ? readEntry(fd, e) : "");

    // OpenDocument: all text lives in content.xml.
    if (find("content.xml") && find("mimetype")) {
      return xmlText(read(find("content.xml")), /<\/(text:p|text:h|table:table-row)>/g);
    }
    // Word: the body, then footnotes.
    if (find("word/document.xml")) {
      return [find("word/document.xml"), find("word/footnotes.xml")]
        .map((e) => xmlText(read(e), /<\/w:p>/g))
        .filter(Boolean)
        .join("\n\n");
    }
    // Excel: cell text lives in the shared string table, or inline in a sheet.
    if (find("xl/workbook.xml")) {
      const shared = xmlText(read(find("xl/sharedStrings.xml")), /<\/si>/g);
      const inline = entries
        .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
        .map((e) => [...read(e).matchAll(/<is>([\s\S]*?)<\/is>/g)].map((m) => xmlText(m[1]!, /<\/t>/g)).join("\n"))
        .filter(Boolean);
      return [shared, ...inline].filter(Boolean).join("\n");
    }
    // PowerPoint: each slide in order, followed by its speaker notes.
    if (find("ppt/presentation.xml")) {
      const slideNo = /slide(\d+)\.xml$/;
      return entries
        .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
        .sort(byNumber(slideNo))
        .map((e) => {
          const n = Number(slideNo.exec(e.name)![1]);
          const body = xmlText(read(e), /<\/a:p>/g);
          // Notes are numbered on their own; the slide's relationships say which are its own.
          const rels = read(find(`ppt/slides/_rels/slide${n}.xml.rels`));
          const target = /Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/.exec(rels)?.[1];
          const note = target ? xmlText(read(find(`ppt/notesSlides/${target}`)), /<\/a:p>/g) : "";
          return [`Slide ${n}`, body, note && `Notes: ${note}`].filter(Boolean).join("\n");
        })
        .join("\n\n");
    }
    throw new Error("Not a Word, Excel, PowerPoint or OpenDocument file");
  } finally {
    fs.closeSync(fd);
  }
}
