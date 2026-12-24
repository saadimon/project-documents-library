import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BASE, Client, makeApp, PASSWORD, setupAdmin } from "./helpers.js";

/**
 * A minimal OpenID provider: discovery, keys and a token endpoint that checks the client
 * secret and PKCE, then issues the ID token the test queued for that code.
 */
const realKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const codes = new Map<string, { challenge: string; idToken: string }>();
let issuer: string;
let server: http.Server;

function jwt(claims: object, key: KeyObject = realKey.privateKey): string {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${enc({ alg: "RS256", kid: "k1", typ: "JWT" })}.${enc(claims)}`;
  return `${data}.${sign("sha256", Buffer.from(data), key).toString("base64url")}`;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const json = (status: number, body: object) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/.well-known/openid-configuration") {
      return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
    }
    if (req.url === "/jwks") return json(200, { keys: [{ ...realKey.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }] });
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const form = new URLSearchParams(raw);
      const entry = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const verifierOk = entry && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === entry.challenge;
      const clientOk = req.headers.authorization === `Basic ${Buffer.from("app:s3cret").toString("base64")}`;
      if (!entry || !verifierOk || !clientOk) return json(400, { error: "invalid_grant" });
      json(200, { access_token: "at", token_type: "Bearer", id_token: entry.idToken });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

let env: ReturnType<typeof makeApp>;
afterEach(() => env.cleanup());
const start = () => (env = makeApp({ oidc: { issuer, clientId: "app", clientSecret: "s3cret", name: "Authentik" } }));

interface Person {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

/**
 * Runs a browser through the flow: start → (provider) → callback. `tamper` alters what the
 * provider sends back. Returns where the app redirected and a client holding any new session.
 */
async function sso(
  person: Person,
  opts: { query?: string; session?: Client; tamper?: (claims: Record<string, unknown>) => { claims?: object; key?: KeyObject; state?: string } } = {},
) {
  const sessionCookie = opts.session?.cookie ? { cookie: opts.session.cookie } : {};
  const begin = await env.app.request(`${BASE}/api/auth/oidc/start?${opts.query ?? ""}`, { headers: sessionCookie });
  const to = new URL(begin.headers.get("location")!);
  const flowCookie = /cac_oidc=[^;]+/.exec(begin.headers.get("set-cookie") ?? "")![0];
  const claims: Record<string, unknown> = { iss: issuer, aud: "app", exp: Math.floor(Date.now() / 1000) + 300, iat: Math.floor(Date.now() / 1000), nonce: to.searchParams.get("nonce"), ...person };
  const t = opts.tamper?.(claims) ?? {};
  const code = `code-${Math.random()}`;
  codes.set(code, { challenge: to.searchParams.get("code_challenge")!, idToken: jwt(t.claims ?? claims, t.key) });
  const state = t.state ?? to.searchParams.get("state")!;
  const back = await env.app.request(`${BASE}/api/auth/oidc/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
    headers: { cookie: [flowCookie, opts.session?.cookie].filter(Boolean).join("; ") },
  });
  const client = new Client(env.app);
  const session = /cac_session=([^;]+)/.exec(back.headers.get("set-cookie") ?? "");
  if (session) client.cookie = `cac_session=${session[1]}`;
  return { location: back.headers.get("location")!, client, signedIn: session !== null };
}

describe("single sign-on", () => {
  it("signs in connected and verified users, creates invited ones and refuses everyone else", async () => {
    start();
    const { client: admin } = await setupAdmin(env.app);

    // An existing account is matched by a verified email, then by the provider's subject.
    const first = await sso({ sub: "u-admin", email: "admin@example.com", email_verified: true }, { query: "returnTo=/p/demo" });
    expect(first).toMatchObject({ location: "/p/demo", signedIn: true });
    expect((await first.client.get("/api/auth/me")).body.user.email).toBe("admin@example.com");
    const renamed = await sso({ sub: "u-admin", email: "new-address@example.com" });
    expect((await renamed.client.get("/api/auth/me")).body.user.email).toBe("admin@example.com");

    // An unverified email never takes over an account, and strangers get no account.
    const imposter = await sso({ sub: "u-imposter", email: "admin@example.com", email_verified: false });
    expect(imposter.signedIn).toBe(false);
    expect(imposter.location).toMatch(/^\/login\?sso_error=.*verified/);
    const stranger = await sso({ sub: "u-stranger", email: "stranger@example.com", email_verified: true });
    expect(stranger.signedIn).toBe(false);
    expect(stranger.location).toMatch(/^\/login\?sso_error=.*invite/);
    expect((await admin.get("/api/admin/users")).body.users).toHaveLength(1);

    // An invite link creates the account, with the invite's role and no password.
    const invite = (await admin.post("/api/admin/invites", { email: "new@example.com", role: "member" })).body.token;
    const invited = await sso({ sub: "u-new", email: "new@example.com", name: "New Person" }, { query: `invite=${invite}` });
    expect(invited.signedIn).toBe(true);
    expect((await invited.client.get("/api/auth/me")).body).toMatchObject({ user: { name: "New Person", role: "member" }, hasPassword: false });
    expect((await new Client(env.app).post("/api/auth/login", { email: "new@example.com", password: "" })).status).toBe(400);
    expect((await new Client(env.app).post("/api/auth/login", { email: "new@example.com", password: "anything-at-all" })).status).toBe(401);
    expect((await sso({ sub: "u-other", email: "other@example.com" }, { query: `invite=${invite}` })).signedIn).toBe(false);

    // A signed-in user can connect a provider account whose email isn't verified, and then use it.
    const member = new Client(env.app);
    const invite2 = (await admin.post("/api/admin/invites", { role: "member" })).body.token;
    await member.post("/api/auth/register", { email: "m@example.com", name: "M", password: PASSWORD, inviteToken: invite2 });
    const linked = await sso({ sub: "u-m", email: "m@corp.example" }, { query: "mode=link", session: member });
    expect(linked.location).toBe("/settings?sso=connected");
    expect((await member.get("/api/auth/me")).body.sso).toMatchObject({ email: "m@corp.example" });
    expect((await (await sso({ sub: "u-m", email: "m@corp.example" })).client.get("/api/auth/me")).body.user.email).toBe("m@example.com");
    // Nobody can disconnect their only way to sign in.
    expect((await invited.client.delete("/api/auth/oidc/identity")).status).toBe(400);

    // Disabled users stay out.
    await admin.patch(`/api/admin/users/${(await member.get("/api/auth/me")).body.user.id}`, { disabled: true });
    expect((await sso({ sub: "u-m" })).signedIn).toBe(false);
  });

  it("rejects responses that are forged, replayed or meant for another app", async () => {
    start();
    await setupAdmin(env.app);
    const admin = { sub: "u-admin", email: "admin@example.com", email_verified: true };
    const cases: [string, NonNullable<Parameters<typeof sso>[1]>["tamper"]][] = [
      ["wrong state", () => ({ state: "forged" })],
      ["signed with another key", () => ({ key: otherKey.privateKey })],
      ["nonce from another sign-in", (c) => ({ claims: { ...c, nonce: "replayed" } })],
      ["another app's token", (c) => ({ claims: { ...c, aud: "some-other-app" } })],
      ["another issuer", (c) => ({ claims: { ...c, iss: "https://evil.example" } })],
      ["expired", (c) => ({ claims: { ...c, exp: Math.floor(Date.now() / 1000) - 600 } })],
    ];
    for (const [label, tamper] of cases) {
      const r = await sso(admin, { tamper });
      expect([label, r.signedIn, r.location.startsWith("/login?sso_error=")]).toEqual([label, false, true]);
    }
    expect((await sso(admin)).signedIn).toBe(true);
  });
});
