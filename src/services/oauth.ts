/**
 * OAuth 2.1 authorization server for remote MCP clients (the claude.ai connector,
 * Claude Code, any client following the MCP authorization spec).
 *
 * Flow: the client discovers metadata, registers itself (RFC 7591), sends the user
 * to /oauth/authorize (a page in the web UI), and exchanges the code with PKCE
 * (S256 only) for an access token that works only at /mcp, plus a rotating refresh
 * token. Every token hangs off a grant, which the user can revoke in Settings.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { now, transaction } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { hashSecret, newId, newSecret } from "../lib/crypto.js";
import { badRequest, forbidden, notFound } from "../lib/errors.js";
import { audit } from "./audit.js";
import type { Actor, Ctx, UserRow } from "./context.js";

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Registrations nobody completed a sign-in with are dropped after this. */
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

export const SCOPES = { read: "documents:read", write: "documents:write" } as const;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
type AuthMethod = (typeof AUTH_METHODS)[number];

/** An error in RFC 6749 form: `{ error, error_description }`. */
export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface ClientRow {
  id: string;
  secret_hash: string | null;
  name: string;
  redirect_uris: string;
  auth_method: AuthMethod;
  created_at: string;
}

interface GrantRow {
  id: string;
  client_id: string;
  user_id: string;
  read_only: number;
  revoked_at: string | null;
}

export const mcpResource = (ctx: Ctx) => `${ctx.config.baseUrl}/mcp`;
export const issuer = (ctx: Ctx) => ctx.config.baseUrl;

// -------------------------------------------------------------------- metadata

/** RFC 9728: tells MCP clients which authorization server protects /mcp. */
export function protectedResourceMetadata(ctx: Ctx) {
  return {
    resource: mcpResource(ctx),
    authorization_servers: [issuer(ctx)],
    scopes_supported: [SCOPES.read, SCOPES.write],
    bearer_methods_supported: ["header"],
    resource_name: "Project Documents Library",
  };
}

/** RFC 8414 authorization server metadata. */
export function authorizationServerMetadata(ctx: Ctx) {
  const base = issuer(ctx);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    scopes_supported: [SCOPES.read, SCOPES.write],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: [...AUTH_METHODS],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  };
}

// ---------------------------------------------------------------- registration

/**
 * Redirect URIs a client may register: https, http only on loopback (native apps,
 * RFC 8252), or an app's private-use scheme. Never schemes that run code.
 */
function assertRedirectUri(uri: string): void {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw new OAuthError(400, "invalid_redirect_uri", `Not an absolute URL: ${uri}`);
  }
  if (u.hash) throw new OAuthError(400, "invalid_redirect_uri", "Redirect URIs cannot have a fragment");
  const scheme = u.protocol.slice(0, -1);
  if (scheme === "https") return;
  if (scheme === "http") {
    if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return;
    throw new OAuthError(400, "invalid_redirect_uri", "http redirect URIs are only allowed on localhost");
  }
  if (["javascript", "data", "file", "vbscript", "blob", "about"].includes(scheme) || !/^[a-z][a-z0-9+.-]*$/.test(scheme)) {
    throw new OAuthError(400, "invalid_redirect_uri", `Scheme "${scheme}" is not allowed`);
  }
}

export interface RegistrationInput {
  redirect_uris: string[];
  client_name?: string | undefined;
  token_endpoint_auth_method?: string | undefined;
  grant_types?: string[] | undefined;
  response_types?: string[] | undefined;
}

export function registerClient(ctx: Ctx, input: RegistrationInput) {
  if (!input.redirect_uris.length) throw new OAuthError(400, "invalid_redirect_uri", "At least one redirect URI is required");
  input.redirect_uris.forEach(assertRedirectUri);
  const method = (input.token_endpoint_auth_method ?? "client_secret_basic") as AuthMethod;
  if (!AUTH_METHODS.includes(method)) {
    throw new OAuthError(400, "invalid_client_metadata", `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}`);
  }
  const grantTypes = input.grant_types ?? ["authorization_code"];
  if (grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    throw new OAuthError(400, "invalid_client_metadata", "Only authorization_code and refresh_token grants are supported");
  }
  if ((input.response_types ?? ["code"]).some((r) => r !== "code")) {
    throw new OAuthError(400, "invalid_client_metadata", 'Only response_type "code" is supported');
  }

  const id = newId();
  const secret = method === "none" ? null : newSecret("pdls");
  const name = (input.client_name ?? "").trim().slice(0, 100) || "Unnamed client";
  const createdAt = now();
  run(
    ctx.db,
    "INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris, auth_method, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    secret ? hashSecret(secret) : null,
    name,
    JSON.stringify(input.redirect_uris),
    method,
    createdAt,
  );
  audit(ctx, null, "oauth.client.register", "oauth_client", id, { name, redirectUris: input.redirect_uris });
  return {
    client_id: id,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.parse(createdAt) / 1000),
    client_name: name,
    redirect_uris: input.redirect_uris,
    grant_types: grantTypes,
    response_types: ["code"],
    token_endpoint_auth_method: method,
  };
}

// ------------------------------------------------------------------- authorize

export interface AuthorizeParams {
  response_type?: string | undefined;
  client_id?: string | undefined;
  redirect_uri?: string | undefined;
  state?: string | undefined;
  scope?: string | undefined;
  code_challenge?: string | undefined;
  code_challenge_method?: string | undefined;
  resource?: string | undefined;
}

function loopback(u: URL): boolean {
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

/** Exact match, except that loopback redirects may use any port (RFC 8252 §7.3). */
function redirectAllowed(client: ClientRow, uri: string): boolean {
  const registered = JSON.parse(client.redirect_uris) as string[];
  if (registered.includes(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (!loopback(u)) return false;
  return registered.some((r) => {
    const v = new URL(r);
    return loopback(v) && v.hostname === u.hostname && v.pathname === u.pathname && v.search === u.search;
  });
}

function redirectWith(ctx: Ctx, redirectUri: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  u.searchParams.set("iss", issuer(ctx)); // RFC 9207: lets the client detect mix-up attacks
  return u.toString();
}

type Checked =
  | { ok: true; client: ClientRow; redirectUri: string; state: string | undefined; codeChallenge: string; readOnlyRequested: boolean }
  | { ok: false; redirectTo: string };

/**
 * Validates an authorization request. Problems with the client or redirect URI
 * throw: redirecting to an unverified URI would make this an open redirector.
 * Anything else is reported back to the client's redirect URI.
 */
function checkAuthorize(ctx: Ctx, p: AuthorizeParams): Checked {
  const client = p.client_id ? one<ClientRow>(ctx.db, "SELECT * FROM oauth_clients WHERE id = ?", p.client_id) : undefined;
  if (!client) throw badRequest("Unknown application. Ask it to connect again.");
  if (!p.redirect_uri || !redirectAllowed(client, p.redirect_uri)) {
    throw badRequest("This application's redirect address isn't registered. Ask it to connect again.");
  }
  const fail = (error: string, description: string): Checked => ({
    ok: false,
    redirectTo: redirectWith(ctx, p.redirect_uri!, { error, error_description: description, state: p.state }),
  });
  if (p.response_type !== "code") return fail("unsupported_response_type", 'response_type must be "code"');
  if (!p.code_challenge || p.code_challenge_method !== "S256") {
    return fail("invalid_request", "PKCE with code_challenge_method S256 is required");
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) return fail("invalid_request", "Malformed code_challenge");
  if (p.resource !== undefined && p.resource !== mcpResource(ctx)) {
    return fail("invalid_target", `This server only issues tokens for ${mcpResource(ctx)}`);
  }
  // Unknown scopes (e.g. offline_access) are ignored rather than refused, for compatibility.
  const scopes = new Set((p.scope ?? "").split(" ").filter(Boolean));
  const readOnlyRequested = scopes.has(SCOPES.read) && !scopes.has(SCOPES.write);
  return { ok: true, client, redirectUri: p.redirect_uri, state: p.state, codeChallenge: p.code_challenge, readOnlyRequested };
}

/** What the consent page shows, or where to send the browser straight back to. */
export function describeAuthorize(ctx: Ctx, actor: Actor, p: AuthorizeParams) {
  requireSession(actor);
  const checked = checkAuthorize(ctx, p);
  if (!checked.ok) return { redirectTo: checked.redirectTo };
  const target = new URL(checked.redirectUri);
  return {
    client: {
      name: checked.client.name,
      // Shown so users can spot an app impersonating another: the name is self-chosen.
      redirectHost: target.protocol === "https:" || target.protocol === "http:" ? target.host : target.protocol.slice(0, -1),
      registeredAt: checked.client.created_at,
    },
    readOnlyRequested: checked.readOnlyRequested,
  };
}

function requireSession(actor: Actor): void {
  // Consent must come from a person in the browser, never from a token.
  if (actor.via !== "session") throw forbidden("Only a signed-in session can authorize applications");
}

/** Records the user's decision and returns where to send the browser. */
export function decideAuthorize(ctx: Ctx, actor: Actor, p: AuthorizeParams, decision: { approve: boolean; readOnly: boolean }) {
  requireSession(actor);
  const checked = checkAuthorize(ctx, p);
  if (!checked.ok) return { redirectTo: checked.redirectTo };
  if (!decision.approve) {
    return { redirectTo: redirectWith(ctx, checked.redirectUri, { error: "access_denied", error_description: "The user declined", state: checked.state }) };
  }
  const readOnly = decision.readOnly || checked.readOnlyRequested;
  const code = newSecret("caz");
  transaction(ctx.db, () => {
    // One grant per user and app: reconnecting updates it instead of piling up entries.
    let grant = one<GrantRow>(
      ctx.db,
      "SELECT * FROM oauth_grants WHERE client_id = ? AND user_id = ? AND revoked_at IS NULL",
      checked.client.id,
      actor.user.id,
    );
    if (grant) {
      run(ctx.db, "UPDATE oauth_grants SET read_only = ? WHERE id = ?", readOnly ? 1 : 0, grant.id);
    } else {
      const id = newId();
      run(
        ctx.db,
        "INSERT INTO oauth_grants (id, client_id, user_id, read_only, created_at) VALUES (?, ?, ?, ?, ?)",
        id,
        checked.client.id,
        actor.user.id,
        readOnly ? 1 : 0,
        now(),
      );
      grant = { id } as GrantRow;
    }
    run(
      ctx.db,
      "INSERT INTO oauth_codes (code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)",
      hashSecret(code),
      grant.id,
      checked.redirectUri,
      checked.codeChallenge,
      new Date(Date.now() + CODE_TTL_MS).toISOString(),
    );
    audit(ctx, actor, "oauth.authorize", "oauth_grant", grant.id, { client: checked.client.name, readOnly });
  });
  return { redirectTo: redirectWith(ctx, checked.redirectUri, { code, state: checked.state }) };
}

// ----------------------------------------------------------------------- token

export interface TokenRequest {
  grant_type?: string | undefined;
  code?: string | undefined;
  redirect_uri?: string | undefined;
  code_verifier?: string | undefined;
  refresh_token?: string | undefined;
  client_id?: string | undefined;
  client_secret?: string | undefined;
  resource?: string | undefined;
}

function secretMatches(secret: string, hash: string): boolean {
  const a = Buffer.from(hashSecret(secret), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Identifies the client from the form or HTTP Basic credentials, as it registered. */
function authenticateClient(ctx: Ctx, req: TokenRequest, basic: { id: string; secret: string } | null): ClientRow {
  const id = basic?.id ?? req.client_id;
  const client = id ? one<ClientRow>(ctx.db, "SELECT * FROM oauth_clients WHERE id = ?", id) : undefined;
  const invalid = new OAuthError(401, "invalid_client", "Client authentication failed");
  if (!client) throw invalid;
  if (client.auth_method === "none") return client;
  const secret = client.auth_method === "client_secret_basic" ? basic?.secret : (req.client_secret ?? basic?.secret);
  if (!secret || !client.secret_hash || !secretMatches(secret, client.secret_hash)) throw invalid;
  return client;
}

function revokeGrant(ctx: Ctx, grantId: string): void {
  run(ctx.db, "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now(), grantId);
  run(ctx.db, "DELETE FROM oauth_tokens WHERE grant_id = ?", grantId);
}

function activeGrant(ctx: Ctx, grantId: string): GrantRow & { disabled: number } {
  const grant = one<GrantRow & { disabled: number }>(
    ctx.db,
    "SELECT g.*, u.disabled FROM oauth_grants g JOIN users u ON u.id = g.user_id WHERE g.id = ?",
    grantId,
  );
  if (!grant || grant.revoked_at || grant.disabled) throw new OAuthError(400, "invalid_grant", "Access was revoked");
  return grant;
}

function issueTokens(ctx: Ctx, grant: GrantRow) {
  const access = newSecret("cao");
  const refresh = newSecret("car");
  const ts = Date.now();
  run(
    ctx.db,
    "INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, 'access', ?)",
    hashSecret(access),
    grant.id,
    new Date(ts + ACCESS_TTL_S * 1000).toISOString(),
  );
  run(
    ctx.db,
    "INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, 'refresh', ?)",
    hashSecret(refresh),
    grant.id,
    new Date(ts + REFRESH_TTL_MS).toISOString(),
  );
  run(ctx.db, "UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", now(), grant.id);
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope: grant.read_only ? SCOPES.read : `${SCOPES.read} ${SCOPES.write}`,
  };
}

/** The token endpoint: exchanges a code (with its PKCE verifier) or rotates a refresh token. */
export function exchangeToken(ctx: Ctx, req: TokenRequest, basic: { id: string; secret: string } | null) {
  const client = authenticateClient(ctx, req, basic);
  if (req.resource !== undefined && req.resource !== mcpResource(ctx)) {
    throw new OAuthError(400, "invalid_target", `This server only issues tokens for ${mcpResource(ctx)}`);
  }
  // Errors that revoke a grant must commit, so they are returned out of the transaction, not thrown.
  const result = transaction(ctx.db, (): { tokens: ReturnType<typeof issueTokens> } | { error: OAuthError } => {
    if (req.grant_type === "authorization_code") {
      if (!req.code || !req.redirect_uri || !req.code_verifier) {
        return { error: new OAuthError(400, "invalid_request", "code, redirect_uri and code_verifier are required") };
      }
      const row = one<{ grant_id: string; redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null; client_id: string }>(
        ctx.db,
        "SELECT c.*, g.client_id FROM oauth_codes c JOIN oauth_grants g ON g.id = c.grant_id WHERE c.code_hash = ?",
        hashSecret(req.code),
      );
      const bad = { error: new OAuthError(400, "invalid_grant", "The authorization code is invalid or expired") };
      if (!row || row.client_id !== client.id) return bad;
      if (row.used_at) {
        // A replayed code means it leaked: revoke everything issued from it (RFC 6749 §4.1.2).
        revokeGrant(ctx, row.grant_id);
        return bad;
      }
      if (Date.parse(row.expires_at) < Date.now() || row.redirect_uri !== req.redirect_uri) return bad;
      const challenge = createHash("sha256").update(req.code_verifier).digest("base64url");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(req.code_verifier) || challenge !== row.code_challenge) {
        return { error: new OAuthError(400, "invalid_grant", "PKCE verification failed") };
      }
      run(ctx.db, "UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?", now(), hashSecret(req.code));
      return { tokens: issueTokens(ctx, activeGrant(ctx, row.grant_id)) };
    }

    if (req.grant_type === "refresh_token") {
      if (!req.refresh_token) return { error: new OAuthError(400, "invalid_request", "refresh_token is required") };
      const row = one<{ grant_id: string; expires_at: string; used_at: string | null; client_id: string }>(
        ctx.db,
        `SELECT t.grant_id, t.expires_at, t.used_at, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
         WHERE t.token_hash = ? AND t.kind = 'refresh'`,
        hashSecret(req.refresh_token),
      );
      const bad = { error: new OAuthError(400, "invalid_grant", "The refresh token is invalid or expired") };
      if (!row || row.client_id !== client.id) return bad;
      if (row.used_at) {
        // Rotation means each refresh token works once; reuse signals theft (OAuth 2.1 §4.3.1).
        revokeGrant(ctx, row.grant_id);
        return bad;
      }
      if (Date.parse(row.expires_at) < Date.now()) return bad;
      run(ctx.db, "UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?", now(), hashSecret(req.refresh_token));
      return { tokens: issueTokens(ctx, activeGrant(ctx, row.grant_id)) };
    }

    return { error: new OAuthError(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token") };
  });
  if ("error" in result) throw result.error;
  return result.tokens;
}

/** Resolves an OAuth access token. Only /mcp accepts these: it is the token's audience. */
export function authenticateAccessToken(ctx: Ctx, value: string): Actor | null {
  const row = one<UserRow & { grant_id: string; read_only: number; last_used_at: string | null }>(
    ctx.db,
    `SELECT u.*, g.id AS grant_id, g.read_only, g.last_used_at
     FROM oauth_tokens t
     JOIN oauth_grants g ON g.id = t.grant_id
     JOIN users u ON u.id = g.user_id
     WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ? AND g.revoked_at IS NULL`,
    hashSecret(value),
    now(),
  );
  if (!row || row.disabled) return null;
  const { grant_id, read_only, last_used_at, ...user } = row;
  if (!last_used_at || Date.now() - Date.parse(last_used_at) > 60_000) {
    run(ctx.db, "UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", now(), grant_id);
  }
  return { user, via: "oauth", readOnly: read_only === 1 };
}

// ----------------------------------------------------------------- connections

/** Apps the user has authorized, for Settings → Connected apps. */
export function listConnections(ctx: Ctx, actor: Actor) {
  return all<{ id: string; name: string; redirect_uris: string; read_only: number; created_at: string; last_used_at: string | null }>(
    ctx.db,
    `SELECT g.id, c.name, c.redirect_uris, g.read_only, g.created_at, g.last_used_at
     FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
     WHERE g.user_id = ? AND g.revoked_at IS NULL ORDER BY g.created_at DESC`,
    actor.user.id,
  ).map((g) => ({
    id: g.id,
    name: g.name,
    redirectHost: (() => {
      const u = new URL((JSON.parse(g.redirect_uris) as string[])[0]!);
      return u.host || u.protocol.slice(0, -1);
    })(),
    readOnly: g.read_only === 1,
    createdAt: g.created_at,
    lastUsedAt: g.last_used_at,
  }));
}

export function revokeConnection(ctx: Ctx, actor: Actor, grantId: string): void {
  requireSession(actor);
  const grant = one<GrantRow>(ctx.db, "SELECT * FROM oauth_grants WHERE id = ? AND user_id = ? AND revoked_at IS NULL", grantId, actor.user.id);
  if (!grant) throw notFound("Connected app");
  transaction(ctx.db, () => revokeGrant(ctx, grant.id));
  audit(ctx, actor, "oauth.revoke", "oauth_grant", grant.id);
}

/** Hourly housekeeping: expired codes and tokens, and registrations never used to sign in. */
export function purgeExpiredOAuth(ctx: Ctx): void {
  const ts = now();
  run(ctx.db, "DELETE FROM oauth_codes WHERE expires_at < ?", ts);
  run(ctx.db, "DELETE FROM oauth_tokens WHERE expires_at < ?", ts);
  run(
    ctx.db,
    `DELETE FROM oauth_clients WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)`,
    new Date(Date.now() - UNUSED_CLIENT_TTL_MS).toISOString(),
  );
}
