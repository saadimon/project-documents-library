import { getConnInfo } from "@hono/node-server/conninfo";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { forbidden, tooManyRequests, unauthorized } from "../lib/errors.js";
import type { Ctx } from "../services/context.js";
import { authenticateSession, authenticateToken } from "../services/users.js";
import { SESSION_COOKIE, type C, type Env } from "./env.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Resolves the caller from an `Authorization: Bearer` API token or the session cookie.
 * A bearer token that is present but invalid is rejected outright, never ignored.
 */
export function authenticate(ctx: Ctx): MiddlewareHandler<Env> {
  const allowedOrigin = new URL(ctx.config.baseUrl).origin;
  return async (c, next) => {
    c.set("actor", null);
    c.set("sessionToken", null);

    const header = c.req.header("authorization");
    if (header) {
      const m = /^Bearer\s+(\S+)$/i.exec(header);
      const actor = m ? authenticateToken(ctx, m[1]!) : null;
      if (!actor) throw unauthorized("Invalid or revoked API token");
      if (actor.readOnly && !SAFE_METHODS.has(c.req.method)) {
        throw forbidden("This API token is read-only");
      }
      c.set("actor", actor);
      return next();
    }

    const cookie = getCookie(c, SESSION_COOKIE);
    if (cookie) {
      const actor = authenticateSession(ctx, cookie);
      if (actor) {
        // Cookies are sent automatically by browsers, so a state-changing request
        // authenticated by cookie must come from our own origin (CSRF protection).
        if (!SAFE_METHODS.has(c.req.method)) {
          const origin = c.req.header("origin");
          const site = c.req.header("sec-fetch-site");
          const sameOrigin = origin ? origin === allowedOrigin : site === undefined || site === "same-origin";
          if (!sameOrigin) throw forbidden("Cross-origin request rejected");
        }
        c.set("actor", actor);
        c.set("sessionToken", cookie);
      }
    }
    return next();
  };
}

/** Rejects unauthenticated requests. */
export const requireAuth: MiddlewareHandler<Env> = async (c, next) => {
  if (!c.get("actor")) throw unauthorized();
  return next();
};

/**
 * The caller's address, for rate limiting. Behind a reverse proxy (TRUST_PROXY) every
 * connection comes from the proxy, so use the address it appended to X-Forwarded-For:
 * the last entry, the only one a client cannot forge through a single proxy.
 */
export function clientIp(c: C, trustProxy: boolean): string {
  if (trustProxy) {
    const last = c.req.header("x-forwarded-for")?.split(",").pop()?.trim();
    if (last) return last;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown"; // not running under the Node adapter (e.g. in tests)
  }
}

/** Fixed-window, in-memory attempt limiter for sign-in style endpoints. */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  hit(key: string): void {
    const t = Date.now();
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
    }
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= t) {
      this.hits.set(key, { count: 1, resetAt: t + this.windowMs });
      return;
    }
    entry.count++;
    if (entry.count > this.max) throw tooManyRequests();
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}
