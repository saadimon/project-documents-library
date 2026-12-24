import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { signPreview, verifyPreview } from "../src/preview/token.js";
import { addUser, Client, makeApp, setupAdmin } from "./helpers.js";

const SECRET = "x".repeat(40);

describe("preview tokens", () => {
  it("round-trips, and rejects tampering, other keys and expiry", () => {
    const now = 1_000_000;
    const token = signPreview(SECRET, { vid: "abc", exp: now + 60 });
    expect(verifyPreview(SECRET, token, now)).toEqual({ vid: "abc", exp: now + 60 });
    expect(verifyPreview(SECRET, token, now + 61)).toBeNull();
    expect(verifyPreview("y".repeat(40), token, now)).toBeNull();

    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ vid: "other", exp: now + 60 })).toString("base64url");
    expect(verifyPreview(SECRET, `${forged}.${sig}`, now)).toBeNull();
    expect(verifyPreview(SECRET, `${body}`, now)).toBeNull();
    expect(verifyPreview(SECRET, `${token}.extra`, now)).toBeNull();
  });
});

describe("config", () => {
  it("refuses a preview origin equal to the app origin", () => {
    expect(() =>
      loadConfig({ baseUrl: "https://a.example", previewUrl: "https://a.example/", secretKey: SECRET }),
    ).toThrow(/different origin/);
  });

  it("generates and then reuses a persisted secret", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdl-secret-"));
    const prev = process.env.SECRET_KEY;
    delete process.env.SECRET_KEY;
    try {
      const opts = { dataDir: dir, baseUrl: "http://localhost:8080" };
      const a = loadConfig(opts).secretKey;
      expect(a.length).toBeGreaterThanOrEqual(32);
      expect(loadConfig(opts).secretKey).toBe(a);
      expect(fs.statSync(path.join(dir, "secret.key")).mode & 0o777).toBe(0o600);
    } finally {
      if (prev !== undefined) process.env.SECRET_KEY = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("preview server", () => {
  let env: ReturnType<typeof makeApp>;
  let admin: Client;

  beforeEach(async () => {
    env = makeApp({ previewUrl: "http://localhost:8081" });
    admin = (await setupAdmin(env.app)).client;
    await admin.post("/api/projects", { name: "P", slug: "p" });
  });
  afterEach(() => env.cleanup());

  async function open(slug: string, v?: number) {
    const link = await admin.get(`/api/projects/p/documents/${slug}/preview${v ? `?v=${v}` : ""}`);
    expect(link.status).toBe(200);
    expect(link.body.url).toMatch(/^http:\/\/localhost:8081\/v\//);
    const res = await env.preview.request(link.body.url);
    return { res, html: await res.text(), link: link.body };
  }

  it("renders HTML sandboxed, embeddable only by the app", async () => {
    await admin.put("/api/projects/p/documents/page", { content: "<h1>One</h1><script>x()</script>", type: "html" });
    await admin.put("/api/projects/p/documents/page", { content: "<h1>Two</h1>" });
    expect((await admin.get("/api/projects/p/documents/page")).body.document.previewable).toBe(true);

    const { res, html, link } = await open("page", 1);
    expect(res.status).toBe(200);
    expect(link.version).toBe(1);
    expect(html).toBe("<h1>One</h1><script>x()</script>");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toMatch(/^sandbox allow-scripts/);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("frame-ancestors http://localhost:8080");
    expect((await open("page")).html).toBe("<h1>Two</h1>");
  });

  it("renders markdown on the server with scripts forbidden", async () => {
    await admin.put("/api/projects/p/documents/notes", { content: "# Title\n\n<script>bad()</script>", filename: "n.md" });
    const { res, html } = await open("notes");
    expect(html).toContain("<h1>Title</h1>");
    expect(res.headers.get("content-security-policy")).toMatch(/^sandbox; default-src 'none'/);
  });

  it("wraps React source safely for in-page transpiling", async () => {
    const source = "export default () => <div>{'</script><script>alert(1)</script>'}</div>;";
    await admin.put("/api/projects/p/documents/widget", { content: source, type: "react" });
    const { html } = await open("widget");
    expect(html).toContain('<script type="importmap">');
    // The source is embedded as JSON with every "<" escaped, so it cannot close the script tag.
    expect(html).not.toContain("</script><script>alert(1)");
    const json = /<script id="document-source" type="application\/json">(.*?)<\/script>/s.exec(html)![1]!;
    expect(JSON.parse(json)).toBe(source);
  });

  it("shows SVG as an image and escapes mermaid source", async () => {
    await admin.put("/api/projects/p/documents/logo", { content: "<svg xmlns='http://www.w3.org/2000/svg'/>", type: "svg" });
    const svg = await open("logo");
    expect(svg.html).toContain('<img src="data:image/svg+xml;base64,');
    expect(svg.res.headers.get("content-security-policy")).not.toContain("allow-scripts");

    await admin.put("/api/projects/p/documents/flow", { content: "graph TD; A-->B</pre><b>", type: "mermaid" });
    expect((await open("flow")).html).toContain("A--&gt;B&lt;/pre&gt;&lt;b&gt;");
  });

  it("refuses non-previewable types, invalid links and deleted documents", async () => {
    await admin.put("/api/projects/p/documents/data", { content: "{}", type: "json" });
    expect((await admin.get("/api/projects/p/documents/data/preview")).status).toBe(400);

    expect((await env.preview.request("http://localhost:8081/v/garbage")).status).toBe(410);

    await admin.put("/api/projects/p/documents/gone", { content: "<p>x</p>", type: "html" });
    const link = (await admin.get("/api/projects/p/documents/gone/preview")).body.url;
    await admin.delete("/api/projects/p/documents/gone");
    expect((await env.preview.request(link)).status).toBe(404);
  });

  it("only issues links to people who can see the document", async () => {
    await admin.put("/api/projects/p/documents/page", { content: "<p>x</p>", type: "html" });
    const { client: bob } = await addUser(env.app, admin, "bob@example.com");
    expect((await bob.get("/api/projects/p/documents/page/preview")).status).toBe(404);
  });

  it("allows only the preview origin to be framed by the app", async () => {
    const res = await admin.get("/api/auth/me");
    expect(res.headers.get("content-security-policy")).toContain("frame-src http://localhost:8081");
  });
});

describe("web UI serving", () => {
  let env: ReturnType<typeof makeApp>;
  let webDir: string;

  beforeEach(() => {
    webDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdl-web-"));
    fs.mkdirSync(path.join(webDir, "assets"));
    fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><div id=root></div>");
    fs.writeFileSync(path.join(webDir, "assets", "app-abc123.js"), "console.log(1)");
    env = makeApp({ webDir });
  });
  afterEach(() => {
    env.cleanup();
    fs.rmSync(webDir, { recursive: true, force: true });
  });

  it("serves assets, falls back to index.html for app routes, and keeps API 404s", async () => {
    const asset = await env.app.request("http://localhost:8080/assets/app-abc123.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");

    for (const route of ["/", "/p/billing/d/pricing", "/settings"]) {
      const res = await env.app.request(`http://localhost:8080${route}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('id=root');
      expect(res.headers.get("cache-control")).toBe("no-cache");
    }

    expect((await env.app.request("http://localhost:8080/assets/missing.js")).status).toBe(404);
    // Unknown API routes answer as the API (JSON), never with the app shell.
    const api = await env.app.request("http://localhost:8080/api/nope");
    expect(api.status).toBe(401);
    expect(api.headers.get("content-type")).toContain("application/json");
    expect((await env.app.request("http://localhost:8080/../../etc/passwd")).status).not.toBe(500);
  });
});
