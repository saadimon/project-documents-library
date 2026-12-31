import fs from "node:fs";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { AppError, notFound, tooLarge } from "./lib/errors.js";
import { INLINE_MAX_BYTES } from "./services/documents.js";
import { adminRoutes } from "./http/routes/admin.js";
import { authRoutes } from "./http/routes/auth.js";
import { projectRoutes } from "./http/routes/projects.js";
import { workspaceRoutes } from "./http/routes/workspace.js";
import { authenticate, requireAuth } from "./http/middleware.js";
import { serveWeb } from "./http/static.js";
import { mcpRoutes } from "./mcp/server.js";
import { oauthApiRoutes, oauthRoutes } from "./http/routes/oauth.js";
import { commentRoutes } from "./http/routes/comments.js";
import { taskRoutes } from "./http/routes/tasks.js";
import { boardRoutes } from "./http/routes/board.js";
import { briefRoutes } from "./http/routes/brief.js";
import { shareRoutes } from "./http/routes/shares.js";
import type { Env } from "./http/env.js";
import type { Ctx } from "./services/context.js";

export function createApp(ctx: Ctx) {
  const app = new Hono<Env>();
  const previewOrigin = new URL(ctx.config.previewUrl).origin;
  const appCsp = [
    "default-src 'self'",
    `frame-src ${previewOrigin}`,
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

  app.use(secureHeaders({ crossOriginResourcePolicy: "same-origin" }));
  // Default CSP, unless the route set a stricter one (document content sets a sandbox).
  app.use(async (c, next) => {
    await next();
    if (!c.res.headers.has("content-security-policy")) {
      c.res.headers.set("content-security-policy", appCsp);
    }
  });

  app.get("/healthz", (c) => {
    ctx.db.prepare("SELECT 1").get();
    return c.json({ ok: true });
  });

  const api = new Hono<Env>();
  // Base64 content inflates by 4/3; leave headroom for the JSON envelope. Uploads stream
  // to disk and enforce MAX_DOCUMENT_BYTES themselves.
  const jsonLimit = bodyLimit({
    maxSize: Math.ceil(INLINE_MAX_BYTES * 1.4) + 64 * 1024,
    onError: () => {
      throw tooLarge("Request body is too large; upload big files through /api/uploads");
    },
  });
  api.use((c, next) => (c.req.method === "POST" && c.req.path === "/api/uploads" ? next() : jsonLimit(c, next)));
  api.use(authenticate(ctx));
  api.route("/auth", authRoutes(ctx));
  api.use(requireAuth);
  api.route("/admin", adminRoutes(ctx));
  api.route("/oauth", oauthApiRoutes(ctx));
  api.route("/projects", projectRoutes(ctx));
  api.route("/projects", shareRoutes(ctx));
  api.route("/projects", commentRoutes(ctx));
  api.route("/projects", taskRoutes(ctx));
  api.route("/projects", boardRoutes(ctx));
  api.route("/projects", briefRoutes(ctx));
  api.route("/", workspaceRoutes(ctx));

  app.route("/api", api);
  app.route("/mcp", mcpRoutes(ctx));
  app.route("/", oauthRoutes(ctx));

  if (fs.existsSync(ctx.config.webDir)) app.use(serveWeb(ctx.config.webDir));

  app.notFound(() => {
    throw notFound("Route");
  });

  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(
        { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } },
        err.status,
      );
    }
    console.error(err);
    return c.json({ error: { code: "internal", message: "Internal server error" } }, 500);
  });

  return app;
}
