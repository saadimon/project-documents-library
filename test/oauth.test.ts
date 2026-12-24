import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASE, Client, makeApp, setupAdmin } from "./helpers.js";

let env: ReturnType<typeof makeApp>;
let admin: Client;
afterEach(() => env.cleanup());
beforeEach(async () => {
  env = makeApp();
  admin = (await setupAdmin(env.app)).client;
});

const REDIRECT = "https://client.example/callback";

async function request(path: string, init: RequestInit = {}) {
  const res = await env.app.request(`${BASE}${path}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

async function register(extra: Record<string, unknown> = {}) {
  const r = await request("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...extra }),
  });
  expect(r.status).toBe(201);
  return r.body as { client_id: string; client_secret?: string };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** Runs the browser half as the signed-in admin and returns the code from the redirect. */
async function authorize(clientId: string, challenge: string, opts: { readOnly?: boolean } = {}) {
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  };
  const shown = await admin.get(`/api/oauth/authorize?${new URLSearchParams(params)}`);
  expect(shown.body.client.name).toBe("Test client");
  const decided = await admin.post("/api/oauth/authorize", { params, approve: true, readOnly: opts.readOnly ?? false });
  const back = new URL(decided.body.redirectTo);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("xyz");
  expect(back.searchParams.get("iss")).toBe(BASE);
  return back.searchParams.get("code")!;
}

function token(form: Record<string, string>) {
  return request("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
}

async function mcp(accessToken: string, method = "tools/list", params: unknown = {}) {
  return request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("OAuth for MCP clients", () => {
  it("discovery, registration and PKCE code exchange yield a token that works only at /mcp", async () => {
    const challenge = await request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    const prm = await request("/.well-known/oauth-protected-resource/mcp");
    expect(prm.body).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    const asm = await request("/.well-known/oauth-authorization-server");
    expect(asm.body).toMatchObject({ issuer: BASE, code_challenge_methods_supported: ["S256"] });

    const client = await register();
    const { verifier, challenge: c } = pkce();
    const code = await authorize(client.client_id, c);

    const wrong = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: pkce().verifier });
    expect(wrong.body.error).toBe("invalid_grant");

    const ok = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const access = ok.body.access_token as string;
    expect((await mcp(access)).status).toBe(200);
    // Audience: the token is for the MCP server, not the REST API.
    expect((await new Client(env.app, access).get("/api/projects")).status).toBe(401);

    // Replaying a used code revokes everything issued from it.
    const replay = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier });
    expect(replay.body.error).toBe("invalid_grant");
    expect((await mcp(access)).status).toBe(401);
  });

  it("rotates refresh tokens, treats reuse as theft, and stops on disconnect", async () => {
    const client = await register({ token_endpoint_auth_method: "client_secret_post" });
    const { verifier, challenge } = pkce();
    const code = await authorize(client.client_id, challenge);
    const creds = { client_id: client.client_id, client_secret: client.client_secret! };
    const first = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier, ...creds });
    expect((await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier, client_id: client.client_id })).status).toBe(401);

    const second = await token({ grant_type: "refresh_token", refresh_token: first.body.refresh_token, ...creds });
    expect(second.status).toBe(200);
    expect((await mcp(second.body.access_token)).status).toBe(200);
    // Reusing the rotated-out refresh token revokes the grant, including the newest tokens.
    expect((await token({ grant_type: "refresh_token", refresh_token: first.body.refresh_token, ...creds })).body.error).toBe("invalid_grant");
    expect((await mcp(second.body.access_token)).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: second.body.refresh_token, ...creds })).body.error).toBe("invalid_grant");

    // Reconnect, then disconnect from Settings.
    const again = pkce();
    const code2 = await authorize(client.client_id, again.challenge);
    const fresh = await token({ grant_type: "authorization_code", code: code2, redirect_uri: REDIRECT, code_verifier: again.verifier, ...creds });
    const [connection] = (await admin.get("/api/oauth/connections")).body.connections;
    expect(connection).toMatchObject({ name: "Test client", readOnly: false });
    expect((await admin.delete(`/api/oauth/connections/${connection.id}`)).status).toBe(204);
    expect((await mcp(fresh.body.access_token)).status).toBe(401);
  });

  it("refuses unsafe requests: unregistered redirects, missing PKCE, token-made consent, writes when read-only", async () => {
    const client = await register();
    const base = { response_type: "code", client_id: client.client_id, state: "s", code_challenge: pkce().challenge, code_challenge_method: "S256" };

    // An unregistered redirect URI is never redirected to (no open redirector).
    const evil = await admin.get(`/api/oauth/authorize?${new URLSearchParams({ ...base, redirect_uri: "https://evil.example/cb" })}`);
    expect(evil.status).toBe(400);
    expect(evil.body.redirectTo).toBeUndefined();
    // Other problems go back to the registered redirect as an OAuth error.
    const noPkce = await admin.get(`/api/oauth/authorize?${new URLSearchParams({ ...base, redirect_uri: REDIRECT, code_challenge_method: "plain" })}`);
    expect(new URL(noPkce.body.redirectTo).searchParams.get("error")).toBe("invalid_request");
    // Registration refuses redirect URIs that could run code or leak over plain http.
    for (const uri of ["javascript:alert(1)", "http://evil.example/cb"]) {
      const r = await request("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [uri] }) });
      expect(r.status).toBe(400);
    }

    // Consent needs a person in a browser session: an API token can't approve on the user's behalf.
    const apiToken = (await admin.post("/api/auth/tokens", { name: "script" })).body.token;
    const params = { ...base, redirect_uri: REDIRECT };
    expect((await new Client(env.app, apiToken).post("/api/oauth/authorize", { params, approve: true })).status).toBe(403);

    // A read-only grant can read but not write.
    const { verifier, challenge } = pkce();
    const code = await authorize(client.client_id, challenge, { readOnly: true });
    const ro = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier });
    expect(ro.body.scope).toBe("documents:read");
    const save = await mcp(ro.body.access_token, "tools/call", { name: "create_project", arguments: { name: "Nope" } });
    expect(save.body.result.isError).toBe(true);
  });
});
