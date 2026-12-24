import path from "node:path";

/** Kinds of document, with the MIME type each is stored as when nothing more specific is known. */
export const DOCUMENT_TYPES = {
  pdf: "application/pdf",
  word: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  spreadsheet: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  presentation: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  image: "application/octet-stream",
  audio: "application/octet-stream",
  video: "application/octet-stream",
  html: "text/html",
  react: "text/jsx",
  markdown: "text/markdown",
  svg: "image/svg+xml",
  mermaid: "text/vnd.mermaid",
  code: "text/plain",
  json: "application/json",
  csv: "text/csv",
  text: "text/plain",
  other: "application/octet-stream",
} as const;

export type DocumentType = keyof typeof DOCUMENT_TYPES;
export const DOCUMENT_TYPE_NAMES = Object.keys(DOCUMENT_TYPES) as [DocumentType, ...DocumentType[]];

/** Extension → [type, MIME type]. */
const BY_EXTENSION: Record<string, [DocumentType, string]> = {
  ".pdf": ["pdf", "application/pdf"],
  ".docx": ["word", DOCUMENT_TYPES.word],
  ".odt": ["word", "application/vnd.oasis.opendocument.text"],
  ".doc": ["word", "application/msword"],
  ".rtf": ["word", "application/rtf"],
  ".xlsx": ["spreadsheet", DOCUMENT_TYPES.spreadsheet],
  ".ods": ["spreadsheet", "application/vnd.oasis.opendocument.spreadsheet"],
  ".xls": ["spreadsheet", "application/vnd.ms-excel"],
  ".pptx": ["presentation", DOCUMENT_TYPES.presentation],
  ".odp": ["presentation", "application/vnd.oasis.opendocument.presentation"],
  ".ppt": ["presentation", "application/vnd.ms-powerpoint"],
  ".png": ["image", "image/png"],
  ".jpg": ["image", "image/jpeg"],
  ".jpeg": ["image", "image/jpeg"],
  ".gif": ["image", "image/gif"],
  ".webp": ["image", "image/webp"],
  ".tif": ["image", "image/tiff"],
  ".tiff": ["image", "image/tiff"],
  ".bmp": ["image", "image/bmp"],
  ".heic": ["image", "image/heic"],
  ".mp3": ["audio", "audio/mpeg"],
  ".m4a": ["audio", "audio/mp4"],
  ".aac": ["audio", "audio/aac"],
  ".wav": ["audio", "audio/wav"],
  ".flac": ["audio", "audio/flac"],
  ".ogg": ["audio", "audio/ogg"],
  ".oga": ["audio", "audio/ogg"],
  ".opus": ["audio", "audio/ogg"],
  ".mp4": ["video", "video/mp4"],
  ".m4v": ["video", "video/mp4"],
  ".mov": ["video", "video/quicktime"],
  ".webm": ["video", "video/webm"],
  ".mkv": ["video", "video/x-matroska"],
  ".avi": ["video", "video/x-msvideo"],
  ".html": ["html", "text/html"],
  ".htm": ["html", "text/html"],
  ".jsx": ["react", "text/jsx"],
  ".tsx": ["react", "text/jsx"],
  ".md": ["markdown", "text/markdown"],
  ".markdown": ["markdown", "text/markdown"],
  ".svg": ["svg", "image/svg+xml"],
  ".mmd": ["mermaid", "text/vnd.mermaid"],
  ".mermaid": ["mermaid", "text/vnd.mermaid"],
  ".json": ["json", "application/json"],
  ".csv": ["csv", "text/csv"],
  ".txt": ["text", "text/plain"],
  ".log": ["text", "text/plain"],
};

const CODE_EXTENSIONS = new Set(
  (
    ".js .mjs .cjs .ts .mts .cts .py .rb .go .rs .java .kt .kts .swift .c .h .cc .cpp .hpp .cs .php .sh .bash .zsh " +
    ".ps1 .sql .yaml .yml .toml .ini .css .scss .less .xml .lua .r .pl .dart .scala .vue .svelte .graphql .proto .tf"
  ).split(" "),
);

function extensionOf(filename: string | undefined): string {
  return filename ? path.extname(filename).toLowerCase() : "";
}

/** The type a new document gets from its filename, else from the MIME type its uploader sent. */
export function inferType(filename: string | undefined, mimeType: string | undefined): DocumentType {
  const ext = extensionOf(filename);
  if (BY_EXTENSION[ext]) return BY_EXTENSION[ext][0];
  if (CODE_EXTENSIONS.has(ext)) return "code";
  if (mimeType) {
    const known = Object.values(BY_EXTENSION).find(([, m]) => m === mimeType);
    if (known) return known[0];
    for (const kind of ["image", "audio", "video"] as const) if (mimeType.startsWith(`${kind}/`)) return kind;
    if (mimeType.startsWith("text/")) return "text";
  }
  return ext || mimeType ? "other" : "text";
}

/** The MIME type to store, when the uploader didn't send a specific one. */
export function inferMime(type: DocumentType, filename: string | undefined): string {
  const ext = extensionOf(filename);
  return BY_EXTENSION[ext]?.[1] ?? (CODE_EXTENSIONS.has(ext) ? "text/plain" : DOCUMENT_TYPES[type]);
}

/** Whether content of this MIME type is itself text, indexed as it is. */
export function isTextual(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "image/svg+xml" ||
    mimeType.endsWith("+xml") ||
    mimeType.endsWith("+json")
  );
}

/** isTextual as SQL, over v (document_versions). */
export const TEXTUAL_SQL =
  "(v.mime_type LIKE 'text/%' OR v.mime_type = 'application/json' OR v.mime_type LIKE '%+xml' OR v.mime_type LIKE '%+json')";

/**
 * How text is extracted from a binary format, for search: by reading a PDF's text layer
 * (with OCR for scanned pages), unzipping Office XML, OCR on images, or transcribing sound.
 * null: the format holds no text we can read (or is text already).
 */
export type Extraction = "pdf" | "office" | "ocr" | "transcript";

export const OFFICE_MIME_TYPES = new Set([
  DOCUMENT_TYPES.word,
  DOCUMENT_TYPES.spreadsheet,
  DOCUMENT_TYPES.presentation,
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
]);

/** Image formats Tesseract reads. */
const OCR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/tiff", "image/bmp"]);

export function extractionFor(mimeType: string): Extraction | null {
  if (mimeType === "application/pdf") return "pdf";
  if (OFFICE_MIME_TYPES.has(mimeType)) return "office";
  if (OCR_MIME_TYPES.has(mimeType)) return "ocr";
  if (mimeType.startsWith("audio/") || mimeType.startsWith("video/")) return "transcript";
  return null;
}
