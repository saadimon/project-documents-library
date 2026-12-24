import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import type { Ctx } from "../../services/context.js";
import * as oauth from "../../services/oauth.js";
import { actorOf, type Env } from "../env.js";
import { clientIp, RateLimiter } from "../middleware.js";
import { body, query } from "../validate.js";

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

/** OAuth endpoints answer in RFC 6749 form, not the API's `{ error: { code, message } }`. */
function oauthError(c: Context, err: unknown) {
  if (!(err instanceof oauth.OAuthError)) throw err;
  const headers: Record<string, string> = { ...NO_STORE };
  if (err.status === 401) headers["www-authenticate"] = 'Basic realm="oauth"';
  return c.json({ error: err.code, error_description: err.message }, err.status as 400 | 401, headers);
}

function basicCredentials(header: string | undefined): { id: string; secret: string } | null {
  const m = /^Basic\s+(\S+)$/i.exec(header ?? "");
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const i = decoded.indexOf(":");
  if (i < 0) return null;
  try {
    // RFC 6749 §2.3.1: both parts are form-urlencoded before being joined.
    return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
  } catch {
    return null;
  }
}

const registration = z.looseObject({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

/** Public, unauthenticated: discovery metadata, client registration and the token endpoint. */
export function oauthRoutes(ctx: Ctx) {
  const app = new Hono<Env>();
  // Registration is open by design (RFC 7591), so cap how fast one address can register.
  const registrations = new RateLimiter(20, 60 * 60 * 1000);

  // Browser-based MCP clients call these cross-origin. None of them use cookies.
  const open = cors({ origin: "*", allowHeaders: ["authorization", "content-type", "mcp-protocol-version"], maxAge: 86400 });
  app.use("/.well-known/oauth-*", open);
  app.use("/oauth/register", open);
  app.use("/oauth/token", open);
  app.use("/oauth/*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "invalid_request", error_description: "Body too large" }, 413) }));

  const resourceMetadata = (c: Context) => c.json(oauth.protectedResourceMetadata(ctx));
  app.get("/.well-known/oauth-protected-resource", resourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMetadata);
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(oauth.authorizationServerMetadata(ctx)));

  app.post("/oauth/register", async (c) => {
    try {
      registrations.hit(`oauth-register:${clientIp(c, ctx.config.trustProxy)}`);
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        throw new oauth.OAuthError(400, "invalid_client_metadata", "Body must be JSON");
      }
      const parsed = registration.safeParse(raw);
      if (!parsed.success) {
        throw new oauth.OAuthError(400, "invalid_client_metadata", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      }
      return c.json(oauth.registerClient(ctx, parsed.data), 201, NO_STORE);
    } catch (err) {
      return oauthError(c, err);
    }
  });

  app.post("/oauth/token", async (c) => {
    try {
      if (!(c.req.header("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
        throw new oauth.OAuthError(400, "invalid_request", "Content-Type must be application/x-www-form-urlencoded");
      }
      const form = await c.req.parseBody();
      const field = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : undefined);
      const tokens = oauth.exchangeToken(
        ctx,
        {
          grant_type: field("grant_type"),
          code: field("code"),
          redirect_uri: field("redirect_uri"),
          code_verifier: field("code_verifier"),
          refresh_token: field("refresh_token"),
          client_id: field("client_id"),
          client_secret: field("client_secret"),
          resource: field("resource"),
        },
        basicCredentials(c.req.header("authorization")),
      );
      return c.json(tokens, 200, NO_STORE);
    } catch (err) {
      return oauthError(c, err);
    }
  });

  return app;
}

const authorizeParams = z.object({
  response_type: z.string().max(50).optional(),
  client_id: z.string().max(200).optional(),
  redirect_uri: z.string().max(2000).optional(),
  state: z.string().max(2000).optional(),
  scope: z.string().max(1000).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(20).optional(),
  resource: z.string().max(2000).optional(),
});

/** Under /api/oauth, behind sign-in: the consent page and Settings → Connected apps. */
export function oauthApiRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  app.get("/authorize", (c) => c.json(oauth.describeAuthorize(ctx, actorOf(c), query(c, authorizeParams))));

  app.post("/authorize", async (c) => {
    const input = await body(c, z.object({ params: authorizeParams, approve: z.boolean(), readOnly: z.boolean().default(false) }));
    return c.json(oauth.decideAuthorize(ctx, actorOf(c), input.params, { approve: input.approve, readOnly: input.readOnly }));
  });

  app.get("/connections", (c) => c.json({ connections: oauth.listConnections(ctx, actorOf(c)) }));

  app.delete("/connections/:id", (c) => {
    oauth.revokeConnection(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  return app;
}
