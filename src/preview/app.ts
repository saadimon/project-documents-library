import { Hono } from "hono";
import { fileResponse } from "../lib/file-response.js";
import { previewTarget } from "../services/documents.js";
import type { Ctx } from "../services/context.js";
import { escapeHtml, rawHeaders } from "./page.js";
import { renderPreview } from "./render.js";
import { shareRoutes } from "./share.js";
import { verifyPreview } from "./token.js";

/**
 * The preview server. It runs on its own origin (PREVIEW_URL) so that document code
 * never shares an origin with the app, and it has no sessions: a request is honoured
 * only if it carries a valid signed link from the app.
 */
export function createPreviewApp(ctx: Ctx) {
  const app = new Hono();
  const appOrigin = new URL(ctx.config.baseUrl).origin;

  const common = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
  };

  const notAvailable = (message: string, status: 404 | 410) =>
    new Response(
      `<!doctype html><meta charset="utf-8"><title>Preview unavailable</title>
<body style="font-family:system-ui,sans-serif;padding:32px;color:#555">${escapeHtml(message)}</body>`,
      {
        status,
        headers: {
          ...common,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": `sandbox; default-src 'none'; frame-ancestors ${appOrigin}`,
          "Cache-Control": "no-store",
        },
      },
    );

  app.get("/healthz", (c) => c.json({ ok: true }));

  const verified = (token: string) => {
    const claims = verifyPreview(ctx.config.secretKey, token);
    if (!claims) return notAvailable("This preview link is invalid or has expired. Reopen it from the document page.", 410);
    const target = previewTarget(ctx, claims.vid);
    if (!target || target.deleted_at) return notAvailable("This document is no longer available.", 404);
    return target;
  };

  app.get("/v/:token", (c) => {
    const token = c.req.param("token");
    const target = verified(token);
    if (target instanceof Response) return target;
    const rendered = renderPreview(
      { type: target.type, mimeType: target.mime_type, title: target.title },
      () => ctx.blobs.get(target.blob_hash),
      `${ctx.config.previewUrl}/v/${token}/raw`,
    );
    if (!rendered) return notAvailable("This document type has no rendered preview.", 404);
    return new Response(rendered.html, {
      headers: {
        ...common,
        "Content-Type": "text/html; charset=utf-8",
        // Only the app may embed previews.
        "Content-Security-Policy": `${rendered.csp}; frame-ancestors ${appOrigin}`,
        "Cache-Control": "private, max-age=300",
      },
    });
  });

  // The file itself, for preview pages that load it: images, media, PDF, Word, Excel.
  app.get("/v/:token/raw", (c) => {
    const target = verified(c.req.param("token"));
    if (target instanceof Response) return target;
    return fileResponse(ctx.blobs.pathFor(target.blob_hash), c.req.header("range"), {
      ...common,
      ...rawHeaders(target.mime_type),
      "Cache-Control": "private, max-age=300",
    });
  });

  app.route("/", shareRoutes(ctx, common));

  app.notFound(() => notAvailable("Not found.", 404));
  return app;
}
