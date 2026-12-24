import { Hono } from "hono";
import { isTextual } from "../lib/document-types.js";
import type { Ctx } from "../services/context.js";
import { resolveShare } from "../services/shares.js";
import { escapeHtml, rawHeaders } from "./page.js";
import { fileResponse } from "../lib/file-response.js";
import { canRender, renderPreview } from "./render.js";

/** Text shown inline on a shared page; longer files are offered as a download. */
const MAX_INLINE_TEXT = 2 * 1024 * 1024;

const TYPE_NAMES: Record<string, string> = {
  pdf: "PDF",
  word: "Word",
  spreadsheet: "Spreadsheet",
  presentation: "Slides",
  audio: "Audio",
  video: "Video",
  html: "HTML",
  react: "React",
  markdown: "Markdown",
  svg: "SVG",
  mermaid: "Mermaid",
  code: "Code",
  json: "JSON",
  csv: "CSV",
  text: "Text",
  image: "Image",
  other: "File",
};

/**
 * Public share pages, on the preview origin. Anyone with the link may view, so:
 * no cookies exist here, the outer page runs no scripts, the document renders in a
 * sandboxed frame from the same origin, and nothing is cached or indexed, so a
 * revoked link stops working on the next load.
 */
export function shareRoutes(ctx: Ctx, common: Record<string, string>) {
  const app = new Hono();
  const headers = (extra: Record<string, string>) => ({
    ...common,
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    ...extra,
  });

  const gone = () =>
    new Response(
      page(
        "Link unavailable",
        `<main class="empty"><h1>This link isn't available</h1><p>It may have expired or been turned off. Ask whoever shared it for a new one.</p></main>`,
      ),
      { status: 404, headers: headers({ "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": WRAPPER_CSP }) },
    );

  app.get("/s/:token", (c) => {
    const token = c.req.param("token");
    const share = resolveShare(ctx, token, { countView: true });
    if (!share) return gone();
    const { version } = share;
    let main: string;
    if (canRender(share.type, version.mime_type)) {
      main = `<iframe src="/s/${token}/view" title="${escapeHtml(share.title)}" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"></iframe>`;
    } else if (isTextual(version.mime_type) && version.size <= MAX_INLINE_TEXT) {
      const text = ctx.blobs.get(version.blob_hash).toString("utf8");
      main = `<pre class="source">${escapeHtml(text)}</pre>`;
    } else {
      main = `<main class="empty"><p>This file can't be shown in the browser.</p><p><a class="button" href="/s/${token}/raw">Download it</a></p></main>`;
    }
    const meta = [TYPE_NAMES[share.type] ?? share.type, `version ${version.version}${share.pinned ? "" : " (latest)"}`].join(" · ");
    const body = `<header>
  <div class="title"><strong>${escapeHtml(share.title)}</strong><span>${escapeHtml(meta)}</span></div>
  <a href="/s/${token}/raw">Download</a>
</header>
${share.description ? `<p class="description">${escapeHtml(share.description)}</p>` : ""}
${main}
<footer>Shared from Project Documents Library</footer>`;
    return new Response(page(share.title, body), {
      headers: headers({ "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": WRAPPER_CSP }),
    });
  });

  app.get("/s/:token/view", (c) => {
    const share = resolveShare(ctx, c.req.param("token"), { countView: false });
    if (!share) return gone();
    const rendered = renderPreview(
      { type: share.type, mimeType: share.version.mime_type, title: share.title },
      () => ctx.blobs.get(share.version.blob_hash),
      `${ctx.config.previewUrl}/s/${c.req.param("token")}/raw`,
    );
    if (!rendered) return gone();
    return new Response(rendered.html, {
      // Framed only by its own share page; the CSP sandbox keeps it in an opaque origin.
      headers: headers({ "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": `${rendered.csp}; frame-ancestors 'self'` }),
    });
  });

  app.get("/s/:token/raw", (c) => {
    const share = resolveShare(ctx, c.req.param("token"), { countView: false });
    if (!share) return gone();
    const v = share.version;
    const filename = v.filename ?? share.title;
    const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return fileResponse(
      ctx.blobs.pathFor(v.blob_hash),
      c.req.header("range"),
      headers({
        ...rawHeaders(v.mime_type),
        // A download when opened: never let shared content execute on this origin.
        "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      }),
    );
  });

  return app;
}

const WRAPPER_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "frame-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f7f6f2; --fg: #1d1b16; --muted: #6b665c; --line: #e3e0d8; --surface: #fff; --accent: #c2552d; }
  @media (prefers-color-scheme: dark) { :root { --bg: #171614; --fg: #ece9e2; --muted: #a39e93; --line: #34312c; --surface: #1f1e1b; --accent: #e0774f; } }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; display: flex; flex-direction: column; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 20px; background: var(--surface); border-bottom: 1px solid var(--line); }
  .title { display: flex; flex-direction: column; min-width: 0; }
  .title strong { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .title span, footer, .description { color: var(--muted); font-size: 13px; }
  a { color: var(--accent); font-weight: 600; text-decoration: none; white-space: nowrap; }
  .description { margin: 0; padding: 10px 20px; border-bottom: 1px solid var(--line); }
  iframe { flex: 1; width: 100%; border: 0; background: #fff; }
  .source { flex: 1; margin: 0; padding: 20px; overflow: auto; font: 13px/1.55 ui-monospace, "SF Mono", Menlo, monospace; white-space: pre-wrap; word-break: break-word; }
  .empty { flex: 1; display: grid; place-content: center; text-align: center; padding: 32px; }
  .empty h1 { font-size: 20px; margin: 0 0 8px; }
  .button { display: inline-block; padding: 8px 16px; border-radius: 8px; background: var(--accent); color: #fff; }
  footer { padding: 8px 20px; border-top: 1px solid var(--line); background: var(--surface); }
</style>
</head>
<body>
${body}
</body>
</html>`;
}
