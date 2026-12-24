/**
 * Pieces every preview page shares. Every page is sent with a CSP `sandbox` directive
 * (without allow-same-origin), so even if someone opens a preview link directly it runs in
 * an opaque origin: it cannot read cookies or storage, and it cannot call either origin's
 * API with credentials.
 */
export interface RenderedPreview {
  html: string;
  /** Content-Security-Policy, minus frame-ancestors (added by the server). */
  csp: string;
}

export const CDN = {
  esm: "https://esm.sh",
  babel: "https://unpkg.com/@babel/standalone@7/babel.min.js",
  tailwind: "https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4",
  mermaid: "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs",
  pdfjs: "https://cdn.jsdelivr.net/npm/pdfjs-dist@6",
  mammoth: "https://cdn.jsdelivr.net/npm/mammoth@1/mammoth.browser.min.js",
  sheetjs: "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js",
} as const;

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** JSON that is safe to place inside a <script> element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const BASE_STYLE = `
  :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
  body { margin: 0; padding: 24px; line-height: 1.6; color: CanvasText; background: Canvas; }
  .error { font: 13px/1.5 ui-monospace, monospace; white-space: pre-wrap; padding: 16px;
           border-radius: 8px; background: #fdecec; color: #8a1c1c; border: 1px solid #f3b7b7; }
`;

export function page(title: string, head: string, body: string, style = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${BASE_STYLE}${style}</style>
${head}</head><body>${body}</body></html>`;
}

/**
 * Headers for a file that preview pages load. Those pages run in an opaque origin, so the
 * file must allow any origin to read it: the signed link is the only key, and this origin
 * holds no cookies. Opened directly, it is still sandboxed and never sniffed as HTML.
 */
export function rawHeaders(mimeType: string): Record<string, string> {
  return {
    "Content-Type": mimeType,
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length",
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
}
