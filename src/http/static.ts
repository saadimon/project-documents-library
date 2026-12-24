import fs from "node:fs";
import path from "node:path";
import type { MiddlewareHandler } from "hono";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Serves the built single-page app. Files under /assets have content hashes in their
 * names and are cached forever; every other path that is not a file gets index.html,
 * so client-side routes such as /p/billing work on reload.
 */
export function serveWeb(webDir: string): MiddlewareHandler {
  const root = path.resolve(webDir);
  const index = path.join(root, "index.html");

  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    let urlPath: string;
    try {
      urlPath = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return next();
    }
    if (/^\/(api|mcp|\.well-known|oauth\/(?:token|register))(\/|$)/.test(urlPath) || urlPath === "/healthz") return next();

    const file = path.join(root, path.normalize(urlPath));
    const inRoot = file === root || file.startsWith(root + path.sep);
    let target = index;
    let immutable = false;
    if (inRoot && urlPath !== "/") {
      try {
        if (fs.statSync(file).isFile()) {
          target = file;
          immutable = urlPath.startsWith("/assets/");
        } else if (urlPath.startsWith("/assets/")) {
          return next(); // a missing asset is a 404, not the app shell
        }
      } catch {
        if (urlPath.startsWith("/assets/") || path.extname(urlPath)) return next();
      }
    }
    const body = fs.readFileSync(target);
    return c.body(new Uint8Array(body), 200, {
      "Content-Type": TYPES[path.extname(target)] ?? "application/octet-stream",
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    });
  };
}
