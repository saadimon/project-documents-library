import type { DocumentType } from "../lib/document-types.js";
import { CDN, escapeHtml, page, scriptJson, type RenderedPreview } from "./page.js";

/**
 * Previews of binary files: images, audio and video in the browser's own elements, and
 * PDF, Word and Excel files drawn by open-source viewers loaded from a CDN. The page loads
 * the file from `rawUrl` on the preview origin rather than embedding it, so large files
 * stream and video can seek. Like every preview, the page is sandboxed in an opaque origin.
 */

const BROWSER_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"]);
const BROWSER_AUDIO = new Set(["audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/flac", "audio/ogg", "audio/webm"]);
const BROWSER_VIDEO = new Set(["video/mp4", "video/webm", "video/quicktime", "video/ogg"]);
const SHEETS = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.oasis.opendocument.spreadsheet",
]);
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export function canRenderFile(type: DocumentType, mimeType: string): boolean {
  switch (type) {
    case "image":
      return BROWSER_IMAGES.has(mimeType);
    case "audio":
      return BROWSER_AUDIO.has(mimeType);
    case "video":
      return BROWSER_VIDEO.has(mimeType);
    case "pdf":
      return mimeType === "application/pdf";
    case "word":
      return mimeType === DOCX;
    case "spreadsheet":
      return SHEETS.has(mimeType);
    default:
      return false;
  }
}

const MEDIA_STYLE = `
  body { display: grid; place-items: center; min-height: calc(100vh - 48px); }
  img, video { max-width: 100%; max-height: calc(100vh - 48px); object-fit: contain; }
  audio { width: min(640px, 100%); }
`;

/** Scripts that load a viewer from the CDN and fetch the file; nothing else leaves the page. */
function viewerCsp(rawOrigin: string, cdnOrigins: string[]): string {
  const cdn = cdnOrigins.join(" ");
  return [
    "sandbox allow-scripts allow-downloads",
    "default-src 'none'",
    `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}`,
    `connect-src ${rawOrigin} ${cdn}`,
    "worker-src blob:",
    "img-src data: blob:",
    "style-src 'unsafe-inline'",
    `font-src data: ${cdn}`,
  ].join("; ");
}

const SHOW_ERROR = `
const show = (msg) => {
  const el = document.createElement("pre");
  el.className = "error";
  el.textContent = msg;
  document.body.replaceChildren(el);
};
const fail = (what) => (err) => show("Could not " + what + ":\\n\\n" + (err && err.message ? err.message : String(err)));
const file = async () => {
  const res = await fetch(RAW);
  if (!res.ok) throw new Error("The file could not be loaded (" + res.status + ")");
  return res.arrayBuffer();
};`;

/** PDF.js draws each page onto a canvas as it scrolls into view. */
function pdfPage(title: string, rawUrl: string): string {
  return page(
    title,
    "",
    `<main id="pages"></main>
<script type="module">
const RAW = ${scriptJson(rawUrl)};
const BASE = ${scriptJson(CDN.pdfjs)};
${SHOW_ERROR}
try {
  const pdfjs = await import(BASE + "/build/pdf.min.mjs");
  // In this sandbox PDF.js can't start a worker, so it parses on the page ("fake worker")
  // after importing this script. Fine for documents; very large PDFs just open slower.
  pdfjs.GlobalWorkerOptions.workerSrc = BASE + "/build/pdf.worker.min.mjs";
  const pdf = await pdfjs.getDocument({
    url: RAW,
    cMapUrl: BASE + "/cmaps/",
    standardFontDataUrl: BASE + "/standard_fonts/",
    wasmUrl: BASE + "/wasm/",
  }).promise;
  const pages = document.getElementById("pages");
  const draw = async (n, canvas) => {
    const p = await pdf.getPage(n);
    const width = pages.clientWidth;
    const viewport = p.getViewport({ scale: width / p.getViewport({ scale: 1 }).width });
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.aspectRatio = viewport.width + " / " + viewport.height;
    await p.render({ canvas, viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] }).promise;
  };
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      seen.unobserve(e.target);
      draw(Number(e.target.dataset.page), e.target).catch(fail("draw page " + e.target.dataset.page));
    }
  }, { rootMargin: "800px" });
  for (let n = 1; n <= pdf.numPages; n++) {
    const canvas = document.createElement("canvas");
    canvas.dataset.page = String(n);
    canvas.setAttribute("aria-label", "Page " + n);
    pages.append(canvas);
    seen.observe(canvas);
  }
} catch (err) { fail("open this PDF")(err); }
</script>`,
    `body { padding: 16px; background: color-mix(in srgb, CanvasText 8%, Canvas); }
  #pages { display: flex; flex-direction: column; gap: 16px; max-width: 900px; margin: 0 auto; }
  canvas { width: 100%; aspect-ratio: 1 / 1.414; background: #fff; box-shadow: 0 1px 4px rgb(0 0 0 / 0.2); }`,
  );
}

/** mammoth turns a .docx into plain semantic HTML: headings, lists, tables, images. */
function wordPage(title: string, rawUrl: string): string {
  return page(
    title,
    `<script src="${CDN.mammoth}"></script>`,
    `<main id="doc"></main>
<script>
const RAW = ${scriptJson(rawUrl)};
${SHOW_ERROR}
file()
  .then((arrayBuffer) => mammoth.convertToHtml({ arrayBuffer }))
  .then((result) => { document.getElementById("doc").innerHTML = result.value || "<p><em>This document is empty.</em></p>"; })
  .catch(fail("open this document"));
</script>`,
    `body { max-width: 800px; margin: 0 auto; padding: 32px 24px; }
  img { max-width: 100%; } table { border-collapse: collapse; } td, th { border: 1px solid color-mix(in srgb, CanvasText 20%, Canvas); padding: 4px 8px; }`,
  );
}

/** SheetJS reads .xlsx, .xls and .ods; each sheet gets a tab, showing its first rows. */
function spreadsheetPage(title: string, rawUrl: string): string {
  return page(
    title,
    `<script src="${CDN.sheetjs}"></script>`,
    `<nav id="tabs" role="tablist"></nav><main id="sheet"></main><p id="note"></p>
<script>
const RAW = ${scriptJson(rawUrl)};
const MAX_ROWS = 1000;
${SHOW_ERROR}
file().then((data) => {
  const book = XLSX.read(data, { dense: true });
  const tabs = document.getElementById("tabs");
  const showSheet = (name) => {
    const ws = book.Sheets[name];
    const range = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : null;
    const rows = range ? range.e.r - range.s.r + 1 : 0;
    if (range && rows > MAX_ROWS) range.e.r = range.s.r + MAX_ROWS - 1;
    document.getElementById("sheet").innerHTML = range
      ? XLSX.utils.sheet_to_html(ws, { header: "", footer: "", ...(rows > MAX_ROWS ? { range } : {}) })
      : "<p><em>This sheet is empty.</em></p>";
    document.getElementById("note").textContent = rows > MAX_ROWS ? "Showing the first " + MAX_ROWS + " of " + rows + " rows. Download the file to see them all." : "";
    for (const b of tabs.children) b.setAttribute("aria-selected", String(b.textContent === name));
  };
  for (const name of book.SheetNames) {
    const b = document.createElement("button");
    b.textContent = name;
    b.setAttribute("role", "tab");
    b.onclick = () => showSheet(name);
    tabs.append(b);
  }
  if (book.SheetNames.length < 2) tabs.hidden = true;
  showSheet(book.SheetNames[0]);
}).catch(fail("open this spreadsheet"));
</script>`,
    `body { padding: 0; }
  #tabs { position: sticky; top: 0; display: flex; gap: 4px; padding: 8px; background: Canvas; border-bottom: 1px solid color-mix(in srgb, CanvasText 15%, Canvas); overflow-x: auto; }
  #tabs button { font: inherit; padding: 4px 12px; border: 0; border-radius: 6px; background: none; color: inherit; cursor: pointer; white-space: nowrap; }
  #tabs button[aria-selected="true"] { background: color-mix(in srgb, CanvasText 10%, Canvas); font-weight: 600; }
  #sheet { padding: 12px; overflow: auto; }
  table { border-collapse: collapse; font: 13px/1.4 ui-sans-serif, system-ui, sans-serif; }
  td { border: 1px solid color-mix(in srgb, CanvasText 15%, Canvas); padding: 3px 8px; white-space: nowrap; }
  #note { margin: 0 12px 12px; color: GrayText; font-size: 13px; }`,
  );
}

export function renderFile(type: DocumentType, title: string, rawUrl: string): RenderedPreview | null {
  const rawOrigin = new URL(rawUrl).origin;
  const src = escapeHtml(rawUrl);
  const media = (html: string) => ({
    html: page(title, "", html, MEDIA_STYLE),
    csp: `sandbox; default-src 'none'; img-src ${rawOrigin}; media-src ${rawOrigin}; style-src 'unsafe-inline'`,
  });
  switch (type) {
    case "image":
      return media(`<img src="${src}" alt="${escapeHtml(title)}">`);
    case "audio":
      return media(`<audio controls preload="metadata" src="${src}"></audio>`);
    case "video":
      return media(`<video controls preload="metadata" src="${src}"></video>`);
    case "pdf":
      return { html: pdfPage(title, rawUrl), csp: viewerCsp(rawOrigin, [new URL(CDN.pdfjs).origin]) };
    case "word":
      return { html: wordPage(title, rawUrl), csp: viewerCsp(rawOrigin, [new URL(CDN.mammoth).origin]) };
    case "spreadsheet":
      return { html: spreadsheetPage(title, rawUrl), csp: viewerCsp(rawOrigin, [new URL(CDN.sheetjs).origin]) };
    default:
      return null;
  }
}
