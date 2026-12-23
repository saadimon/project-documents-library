import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { createPreviewApp } from "../src/preview/app.js";
import type { Ctx } from "../src/services/context.js";
import { BlobStore } from "../src/storage/blobs.js";

export const BASE = "http://localhost:8080";
export const PASSWORD = "correct horse battery";

export function makeApp(overrides: Partial<Ctx["config"]> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cac-test-"));
  const config = loadConfig({ dataDir, baseUrl: BASE, ...overrides });
  const db = openDb(dataDir);
  const ctx: Ctx = { db, blobs: new BlobStore(dataDir), config };
  const app = createApp(ctx);
  const preview = createPreviewApp(ctx);
  const cleanup = () => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { app, preview, ctx, cleanup };
}

type App = ReturnType<typeof makeApp>["app"];

export interface Res {
  status: number;
  headers: Headers;
  body: any;
  text: string;
}

/** A tiny HTTP client that keeps a session cookie, or sends a bearer token. */
export class Client {
  cookie: string | null = null;

  constructor(
    private readonly app: App,
    public token: string | null = null,
  ) {}

  async req(method: string, url: string, json?: unknown, headers: Record<string, string> = {}): Promise<Res> {
    const h: Record<string, string> = { ...headers };
    if (json !== undefined) h["content-type"] = "application/json";
    if (this.token) h.authorization = `Bearer ${this.token}`;
    if (this.cookie) {
      h.cookie = this.cookie;
      if (!("origin" in h) && method !== "GET") h.origin = BASE;
    }
    const res = await this.app.request(`${BASE}${url}`, {
      method,
      headers: h,
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      const m = /cac_session=([^;]*)/.exec(setCookie);
      if (m) this.cookie = m[1] ? `cac_session=${m[1]}` : null;
    }
    const text = await res.text();
    let body: any = text;
    if (res.headers.get("content-type")?.includes("application/json")) body = JSON.parse(text);
    return { status: res.status, headers: res.headers, body, text };
  }

  get = (url: string, headers?: Record<string, string>) => this.req("GET", url, undefined, headers);
  post = (url: string, json?: unknown, headers?: Record<string, string>) => this.req("POST", url, json ?? {}, headers);
  put = (url: string, json?: unknown) => this.req("PUT", url, json ?? {});
  patch = (url: string, json?: unknown) => this.req("PATCH", url, json ?? {});
  delete = (url: string) => this.req("DELETE", url);
}

/** Registers the first user (who becomes admin) and returns a signed-in client. */
export async function setupAdmin(app: App, email = "admin@example.com") {
  const c = new Client(app);
  const r = await c.post("/api/auth/register", { email, name: "Admin", password: PASSWORD });
  if (r.status !== 201) throw new Error(`setup failed: ${r.status} ${r.text}`);
  return { client: c, user: r.body.user };
}

/** Invites and registers another user, returning a signed-in client. */
export async function addUser(app: App, admin: Client, email: string, role: "admin" | "member" = "member") {
  const inv = await admin.post("/api/admin/invites", { email, role });
  if (inv.status !== 201) throw new Error(`invite failed: ${inv.status} ${inv.text}`);
  const c = new Client(app);
  const r = await c.post("/api/auth/register", {
    email,
    name: email.split("@")[0],
    password: PASSWORD,
    inviteToken: inv.body.token,
  });
  if (r.status !== 201) throw new Error(`register failed: ${r.status} ${r.text}`);
  return { client: c, user: r.body.user };
}
