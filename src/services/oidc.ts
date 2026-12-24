import { constants, createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify, type webcrypto } from "node:crypto";
import { now, transaction } from "../db/index.js";
import { one, run } from "../db/query.js";
import { AppError, badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { audit } from "./audit.js";
import type { Actor, Ctx, UserRow } from "./context.js";
import { createAccount, requireWritable, userCount } from "./users.js";

/** A published signing key; createPublicKey reads the standard members. */
type JsonWebKey = webcrypto.JsonWebKey & { kid?: string; use?: string };

/**
 * Single sign-on with any OpenID Connect provider: authorization code flow with PKCE,
 * the provider found through discovery, and ID tokens verified against its published
 * keys, so it is safe even when the provider is reached over plain HTTP on a home network.
 *
 * Who may sign in:
 * - someone already connected (provider account → user, in user_identities);
 * - an existing user whose email the provider says is verified (connected on first use);
 * - a new user arriving through an invite link, or the very first user of the workspace.
 * Anyone else is refused: the provider proves who someone is, invites decide who belongs.
 */

const FLOW_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const METADATA_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_S = 60;

export const OIDC_COOKIE = "cac_oidc";
export const oidcEnabled = (ctx: Ctx) => ctx.config.oidc !== null;
export const redirectUri = (ctx: Ctx) => `${ctx.config.baseUrl}/api/auth/oidc/callback`;

function settings(ctx: Ctx) {
  if (!ctx.config.oidc) throw notFound("Single sign-on");
  return ctx.config.oidc;
}

/** Shown to the user, so it names the provider and what to do next. */
const signInError = (message: string) => new AppError(400, "sso_failed", message);

// ------------------------------------------------------------------ provider

interface Metadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}

const metadataCache = new Map<string, { at: number; doc: Metadata }>();
const keysCache = new Map<string, { at: number; keys: JsonWebKey[] }>();

async function getJson(ctx: Ctx, url: string, init: RequestInit = {}): Promise<any> {
  const { name } = settings(ctx);
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => {
    throw new AppError(502, "sso_unreachable", `Can't reach ${name} right now. Try again in a moment.`);
  });
  const body = (await res.json().catch(() => null)) as any;
  if (!res.ok || !body) {
    const detail = body?.error_description ?? body?.error ?? `HTTP ${res.status}`;
    throw new AppError(502, "sso_provider_error", `${name} returned an error: ${String(detail).slice(0, 200)}`);
  }
  return body;
}

async function metadata(ctx: Ctx): Promise<Metadata> {
  const { issuer } = settings(ctx);
  const cached = metadataCache.get(issuer);
  if (cached && Date.now() - cached.at < METADATA_TTL_MS) return cached.doc;
  const doc = (await getJson(ctx, `${issuer}/.well-known/openid-configuration`)) as Metadata;
  // The configured issuer is stored without a trailing slash; providers differ on it.
  if (typeof doc.issuer !== "string" || doc.issuer.replace(/\/+$/, "") !== issuer) {
    throw new AppError(502, "sso_misconfigured", `OIDC_ISSUER doesn't match the issuer the provider reports (${doc.issuer})`);
  }
  for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (typeof doc[k] !== "string") throw new AppError(502, "sso_misconfigured", `The provider's discovery document has no ${k}`);
  }
  metadataCache.set(issuer, { at: Date.now(), doc });
  return doc;
}

/** The provider's signing keys; fetched again when a token names a key we haven't seen (rotation). */
async function signingKey(ctx: Ctx, doc: Metadata, kid: string | undefined, kty: string): Promise<JsonWebKey> {
  const pick = (keys: JsonWebKey[]) =>
    keys.find((k) => k.kty === kty && (k.use === undefined || k.use === "sig") && (kid === undefined || k.kid === kid));
  const cached = keysCache.get(doc.jwks_uri);
  const hit = cached && pick(cached.keys);
  if (hit) return hit;
  // Refetch at most every 10 s, so tokens with unknown key ids can't make us hammer the provider.
  if (!cached || Date.now() - cached.at > 10_000) {
    const { keys } = (await getJson(ctx, doc.jwks_uri)) as { keys: JsonWebKey[] };
    keysCache.set(doc.jwks_uri, { at: Date.now(), keys: Array.isArray(keys) ? keys : [] });
    const fresh = pick(keysCache.get(doc.jwks_uri)!.keys);
    if (fresh) return fresh;
  }
  throw signInError("The sign-in response was signed with a key the provider doesn't publish");
}

// ------------------------------------------------------------------ ID tokens

const ALGORITHMS: Record<string, { kty: string; hash: string | null; scheme: "pkcs1" | "pss" | "ecdsa" | "eddsa" }> = {
  RS256: { kty: "RSA", hash: "sha256", scheme: "pkcs1" },
  RS384: { kty: "RSA", hash: "sha384", scheme: "pkcs1" },
  RS512: { kty: "RSA", hash: "sha512", scheme: "pkcs1" },
  PS256: { kty: "RSA", hash: "sha256", scheme: "pss" },
  PS384: { kty: "RSA", hash: "sha384", scheme: "pss" },
  PS512: { kty: "RSA", hash: "sha512", scheme: "pss" },
  ES256: { kty: "EC", hash: "sha256", scheme: "ecdsa" },
  ES384: { kty: "EC", hash: "sha384", scheme: "ecdsa" },
  ES512: { kty: "EC", hash: "sha512", scheme: "ecdsa" },
  EdDSA: { kty: "OKP", hash: null, scheme: "eddsa" },
};

interface Claims {
  iss: string;
  sub: string;
  aud: string | string[];
  azp?: string;
  exp: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  preferred_username?: string;
}

const decodePart = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/** OIDC Core 3.1.3.7. Symmetric (HS*) and unsigned tokens are refused outright. */
async function verifyIdToken(ctx: Ctx, doc: Metadata, token: string, nonce: string): Promise<Claims> {
  const { clientId } = settings(ctx);
  const parts = token.split(".");
  if (parts.length !== 3) throw signInError("The provider returned a malformed ID token");
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let claims: Claims;
  try {
    header = decodePart(h);
    claims = decodePart(p);
  } catch {
    throw signInError("The provider returned a malformed ID token");
  }
  const alg = ALGORITHMS[header.alg ?? ""];
  if (!alg) throw signInError(`The provider signs ID tokens with ${header.alg}, which isn't supported; use RS256 or ES256`);
  const key = createPublicKey({ key: await signingKey(ctx, doc, header.kid, alg.kty), format: "jwk" });
  const options =
    alg.scheme === "pss"
      ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
      : alg.scheme === "ecdsa"
        ? { key, dsaEncoding: "ieee-p1363" as const }
        : key;
  if (!verify(alg.hash, Buffer.from(`${h}.${p}`), options, Buffer.from(s, "base64url"))) {
    throw signInError("The ID token's signature is invalid");
  }

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== doc.issuer) throw signInError("The ID token was issued by a different provider");
  if (!audiences.includes(clientId) || (audiences.length > 1 && claims.azp !== clientId)) {
    throw signInError("The ID token was issued for a different application");
  }
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < Date.now() / 1000) throw signInError("The sign-in expired; try again");
  if (!claims.nonce || !safeEqual(claims.nonce, nonce)) throw signInError("The sign-in response doesn't belong to this browser; try again");
  if (typeof claims.sub !== "string" || !claims.sub) throw signInError("The ID token has no subject");
  return claims;
}

// ------------------------------------------------------------------ flow state

/**
 * What the callback needs to finish, kept in a short-lived, signed, HttpOnly cookie rather
 * than the database. Matching `state` against it is what stops another site from finishing
 * a sign-in in this browser (login CSRF).
 */
interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  mode: "login" | "link";
  returnTo: string;
  invite: string | null;
  /** For mode "link": the signed-in user who asked to connect. */
  userId: string | null;
  exp: number;
}

const mac = (ctx: Ctx, data: string) => createHmac("sha256", ctx.config.secretKey).update(`oidc.${data}`).digest("base64url");

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readFlow(ctx: Ctx, cookie: string | undefined): Flow | null {
  const [data, sig] = (cookie ?? "").split(".");
  if (!data || !sig || !safeEqual(sig, mac(ctx, data))) return null;
  const flow = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as Flow;
  return flow.exp > Date.now() ? flow : null;
}

/** Where the callback sends the browser on failure, even if the cookie is gone. */
export function flowMode(ctx: Ctx, cookie: string | undefined): Flow["mode"] {
  return readFlow(ctx, cookie)?.mode ?? "login";
}

/** Same-app paths only: never "//evil.example" or "/\evil.example", which browsers treat as another host. */
export function safeReturnTo(path: string | undefined): string {
  return path && path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\") ? path : "/";
}

/** Starts a sign-in (or, for a signed-in user, connecting their provider account). */
export async function beginSignIn(
  ctx: Ctx,
  input: { mode: Flow["mode"]; returnTo?: string | undefined; invite?: string | undefined; actor?: Actor | null },
): Promise<{ url: string; cookie: string; maxAgeSeconds: number }> {
  const { clientId } = settings(ctx);
  if (input.mode === "link" && input.actor?.via !== "session") throw forbidden("Sign in first, then connect your account");
  const doc = await metadata(ctx);
  const flow: Flow = {
    state: randomBytes(24).toString("base64url"),
    nonce: randomBytes(24).toString("base64url"),
    verifier: randomBytes(32).toString("base64url"),
    mode: input.mode,
    returnTo: safeReturnTo(input.returnTo),
    invite: input.invite ?? null,
    userId: input.mode === "link" ? input.actor!.user.id : null,
    exp: Date.now() + FLOW_TTL_MS,
  };
  const url = new URL(doc.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri(ctx),
    scope: "openid email profile",
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const data = Buffer.from(JSON.stringify(flow)).toString("base64url");
  return { url: url.toString(), cookie: `${data}.${mac(ctx, data)}`, maxAgeSeconds: FLOW_TTL_MS / 1000 };
}

// ------------------------------------------------------------------ callback

async function exchangeCode(ctx: Ctx, doc: Metadata, code: string, verifier: string) {
  const { clientId, clientSecret } = settings(ctx);
  const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri(ctx), code_verifier: verifier });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  // client_secret_basic is the spec's default; use client_secret_post only for providers that support nothing else.
  const methods = doc.token_endpoint_auth_methods_supported;
  if (methods && !methods.includes("client_secret_basic") && methods.includes("client_secret_post")) {
    form.set("client_id", clientId);
    form.set("client_secret", clientSecret);
  } else {
    const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, "+"); // RFC 6749 2.3.1
    headers.authorization = `Basic ${Buffer.from(`${enc(clientId)}:${enc(clientSecret)}`).toString("base64")}`;
  }
  const body = (await getJson(ctx, doc.token_endpoint, { method: "POST", headers, body: form })) as { id_token?: string; access_token?: string };
  if (typeof body.id_token !== "string") throw signInError("The provider didn't return an ID token; is the openid scope allowed?");
  return body as { id_token: string; access_token?: string };
}

/** Some providers (Authelia, by default) put email and name only in the userinfo response. */
async function withUserinfo(ctx: Ctx, doc: Metadata, claims: Claims, accessToken: string | undefined): Promise<Claims> {
  if (claims.email || !doc.userinfo_endpoint || !accessToken) return claims;
  const info = (await getJson(ctx, doc.userinfo_endpoint, { headers: { authorization: `Bearer ${accessToken}` } })) as Partial<Claims>;
  if (info.sub !== claims.sub) return claims;
  return { ...claims, email: info.email, email_verified: info.email_verified, name: claims.name ?? info.name, preferred_username: claims.preferred_username ?? info.preferred_username };
}

const isVerified = (c: Claims) => c.email_verified === true || c.email_verified === "true";

/**
 * Finishes the flow the provider redirected back from. Returns the user to sign in as
 * (mode "login") or who was connected (mode "link"), and where to send the browser.
 */
export async function completeSignIn(
  ctx: Ctx,
  cookie: string | undefined,
  query: { code?: string | undefined; state?: string | undefined; error?: string | undefined; error_description?: string | undefined },
  actor: Actor | null,
): Promise<{ mode: Flow["mode"]; user: UserRow; returnTo: string }> {
  const { issuer, name } = settings(ctx);
  const flow = readFlow(ctx, cookie);
  if (!flow || !query.state || !safeEqual(query.state, flow.state)) {
    throw signInError("This sign-in link expired or was opened in a different browser. Start again.");
  }
  if (query.error) {
    throw signInError(query.error === "access_denied" ? `Sign-in was cancelled at ${name}` : `${name}: ${(query.error_description ?? query.error).slice(0, 200)}`);
  }
  if (!query.code) throw signInError(`${name} didn't return an authorization code`);

  const doc = await metadata(ctx);
  const tokens = await exchangeCode(ctx, doc, query.code, flow.verifier);
  const claims = await withUserinfo(ctx, doc, await verifyIdToken(ctx, doc, tokens.id_token, flow.nonce), tokens.access_token);
  const email = typeof claims.email === "string" ? claims.email.trim() : "";

  return transaction(ctx.db, () => {
    const linked = one<UserRow>(
      ctx.db,
      "SELECT u.* FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND i.subject = ?",
      issuer,
      claims.sub,
    );

    if (flow.mode === "link") {
      if (actor?.via !== "session" || actor.user.id !== flow.userId) throw signInError("Your session changed while connecting. Sign in and try again.");
      if (linked && linked.id !== actor.user.id) throw signInError(`This ${name} account is already connected to another user`);
      run(ctx.db, "DELETE FROM user_identities WHERE user_id = ? AND issuer = ?", actor.user.id, issuer);
      run(ctx.db, "INSERT INTO user_identities (issuer, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)", issuer, claims.sub, actor.user.id, email || null, now());
      audit(ctx, actor, "user.identity_link", "user", actor.user.id, { issuer, email: email || null });
      return { mode: flow.mode, user: actor.user, returnTo: flow.returnTo };
    }

    let user = linked;
    if (!user) {
      if (!email) throw signInError(`${name} didn't share an email address. Allow the "email" scope for this app.`);
      const existing = one<UserRow>(ctx.db, "SELECT * FROM users WHERE email = ?", email);
      if (existing && !isVerified(claims)) {
        throw signInError(`${name} doesn't mark ${email} as verified, so it can't be matched to your account. Sign in with your password, then connect ${name} in Settings.`);
      }
      if (existing) user = existing;
      else if (flow.invite || userCount(ctx) === 0) {
        const displayName = (claims.name ?? claims.preferred_username ?? email.split("@")[0] ?? email).trim().slice(0, 100);
        user = createAccount(ctx, { email, name: displayName, passwordHash: "", inviteToken: flow.invite ?? undefined }, "oidc");
      } else {
        throw signInError(`There's no account for ${email} here. Ask a workspace admin for an invite link.`);
      }
      run(ctx.db, "INSERT INTO user_identities (issuer, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)", issuer, claims.sub, user.id, email, now());
    }
    if (user.disabled) throw forbidden("This account is disabled");
    run(ctx.db, "UPDATE user_identities SET last_login_at = ? WHERE issuer = ? AND subject = ?", now(), issuer, claims.sub);
    audit(ctx, { user }, "user.login", "user", user.id, { via: "oidc" });
    return { mode: flow.mode, user, returnTo: flow.returnTo };
  });
}

// ------------------------------------------------------------------ settings

/** The signed-in user's connection to the configured provider, if any. */
export function identityOf(ctx: Ctx, actor: Actor) {
  if (!ctx.config.oidc) return null;
  const row = one<{ email: string | null; created_at: string; last_login_at: string | null }>(
    ctx.db,
    "SELECT email, created_at, last_login_at FROM user_identities WHERE user_id = ? AND issuer = ?",
    actor.user.id,
    ctx.config.oidc.issuer,
  );
  return row ? { email: row.email, connectedAt: row.created_at, lastLoginAt: row.last_login_at } : null;
}

export function disconnectIdentity(ctx: Ctx, actor: Actor): void {
  const { issuer, name } = settings(ctx);
  requireWritable(actor);
  if (actor.via !== "session") throw forbidden("Only a signed-in session can disconnect sign-in methods");
  if (actor.user.password_hash === "") throw badRequest(`Set a password first, or you'd have no way to sign in without ${name}`);
  const { changes } = run(ctx.db, "DELETE FROM user_identities WHERE user_id = ? AND issuer = ?", actor.user.id, issuer);
  if (!changes) throw conflict(`${name} isn't connected`);
  audit(ctx, actor, "user.identity_unlink", "user", actor.user.id, { issuer });
}
