import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { subscribe, type LiveEvent } from "../src/services/live.js";
import { addUser, Client, makeApp, setupAdmin } from "./helpers.js";

let env: ReturnType<typeof makeApp>;
let admin: Client;
beforeEach(async () => {
  env = makeApp({ maxDocumentBytes: 1024 });
  admin = (await setupAdmin(env.app)).client;
});
afterEach(() => env.cleanup());

const html = "<!doctype html><h1>Pricing table</h1><script>alert(1)</script>";

describe("projects", () => {
  it("derives unique slugs and refuses duplicates and slug changes", async () => {
    const a = await admin.post("/api/projects", { name: "Billing Revamp!" });
    expect(a.body.project.slug).toBe("billing-revamp");
    const b = await admin.post("/api/projects", { name: "Billing revamp" });
    expect(b.body.project.slug).toBe("billing-revamp-2");
    expect((await admin.post("/api/projects", { name: "X", slug: "billing-revamp" })).status).toBe(409);
    expect((await admin.post("/api/projects", { name: "X", slug: "Bad Slug" })).status).toBe(400);
    expect((await admin.patch("/api/projects/billing-revamp", { slug: "new" })).status).toBe(400);
  });

  it("hides private projects and gives workspace projects read access", async () => {
    const { client: bob, user: bobUser } = await addUser(env.app, admin, "bob@example.com");
    await admin.post("/api/projects", { name: "Secret", slug: "secret" });
    await admin.post("/api/projects", { name: "Open", slug: "open", visibility: "workspace" });

    expect((await bob.get("/api/projects")).body.projects.map((p: any) => p.slug)).toEqual(["open"]);
    expect((await bob.get("/api/projects/secret")).status).toBe(404);
    expect((await bob.get("/api/projects/open")).body.project.access).toBe("viewer");
    expect((await bob.put("/api/projects/open/documents/x", { content: "hi" })).status).toBe(403);

    // Live updates say which project changed, and only to people who can see it.
    const heard: LiveEvent[] = [];
    const row = env.ctx.db.prepare("SELECT * FROM users WHERE id = ?").get(bobUser.id) as any;
    const off = subscribe({ user: row, via: "session", readOnly: false }, (e) => heard.push(e));
    await admin.put("/api/projects/secret/documents/plan", { content: "hush", title: "Plan" });
    await admin.put("/api/projects/open/documents/menu", { content: "soup", title: "Menu" });
    await new Promise((r) => setTimeout(r, 300));
    off();
    expect(heard).toEqual([{ project: "open" }]);

    await admin.put(`/api/projects/secret/members/${bobUser.id}`, { role: "editor" });
    expect((await bob.get("/api/projects/secret")).body.project.access).toBe("editor");
    expect((await bob.put("/api/projects/secret/documents/x", { content: "hi", title: "X" })).status).toBe(201);
    expect((await bob.patch("/api/projects/secret", { name: "Mine now" })).status).toBe(403);
  });

  it("keeps at least one owner and blocks saves to archived projects", async () => {
    const { user: me } = (await admin.get("/api/auth/me")).body;
    await admin.post("/api/projects", { name: "P", slug: "p" });
    expect((await admin.put(`/api/projects/p/members/${me.id}`, { role: "viewer" })).status).toBe(409);

    await admin.patch("/api/projects/p", { archived: true });
    expect((await admin.put("/api/projects/p/documents/a", { content: "x" })).status).toBe(409);
    expect((await admin.get("/api/projects")).body.projects).toHaveLength(0);
    expect((await admin.get("/api/projects?archived=true")).body.projects).toHaveLength(1);
  });

  it("requires confirmation to delete a project", async () => {
    await admin.post("/api/projects", { name: "P", slug: "p" });
    await admin.put("/api/projects/p/documents/a", { content: "x" });
    expect((await admin.delete("/api/projects/p")).status).toBe(400);
    expect((await admin.delete("/api/projects/p?confirm=p")).status).toBe(204);
    expect((await admin.get("/api/projects/p")).status).toBe(404);
    expect((await admin.get("/api/search?q=x")).body.items).toHaveLength(0);
  });
});

describe("documents and versions", () => {
  beforeEach(async () => {
    await admin.post("/api/projects", { name: "Billing", slug: "billing" });
  });

  it("creates, versions and deduplicates saves", async () => {
    const created = await admin.post("/api/projects/billing/documents", {
      title: "Pricing Table",
      content: html,
      filename: "pricing.html",
      tags: ["Status: Draft", "dashboard"],
      sourceUrl: "https://claude.ai/chat/abc",
    });
    expect(created.status).toBe(201);
    const a = created.body.document;
    expect(a).toMatchObject({
      ref: "billing/pricing-table",
      type: "html",
      latestVersion: 1,
      tags: ["dashboard", "status:draft"],
      created: true,
    });
    expect(a.latest.mimeType).toBe("text/html");

    const same = await admin.put("/api/projects/billing/documents/pricing-table", { content: html });
    expect(same.status).toBe(200);
    expect(same.body.document).toMatchObject({ latestVersion: 1, unchanged: true });

    const v2 = await admin.put("/api/projects/billing/documents/pricing-table", {
      content: html.replace("Pricing", "Plans"),
      message: "rename heading",
      tags: ["status:final"],
    });
    expect(v2.body.document).toMatchObject({ latestVersion: 2, unchanged: false });
    // Tags on save are additive.
    expect(v2.body.document.tags).toEqual(["dashboard", "status:draft", "status:final"]);

    const versions = await admin.get("/api/projects/billing/documents/pricing-table/versions");
    expect(versions.body.versions.map((v: any) => [v.version, v.message])).toEqual([
      [2, "rename heading"],
      [1, ""],
    ]);

    expect((await admin.post("/api/projects/billing/documents", { slug: "pricing-table", content: "x" })).status).toBe(409);
    const auto = await admin.post("/api/projects/billing/documents", { title: "Pricing table", content: "x" });
    expect(auto.body.document.slug).toBe("pricing-table-2");
  });

  it("serves content safely, by version", async () => {
    await admin.put("/api/projects/billing/documents/page", { content: html, type: "html" });
    await admin.put("/api/projects/billing/documents/page", { content: "<p>v2</p>" });

    const latest = await admin.get("/api/projects/billing/documents/page/content");
    expect(latest.text).toBe("<p>v2</p>");
    expect(latest.headers.get("x-document-version")).toBe("2");
    expect(latest.headers.get("content-security-policy")).toContain("sandbox");
    expect(latest.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(latest.headers.get("x-content-type-options")).toBe("nosniff");

    const v1 = await admin.get("/api/projects/billing/documents/page/content?v=1");
    expect(v1.text).toBe(html);
    expect(v1.headers.get("cache-control")).toContain("immutable");
    const cached = await admin.get("/api/projects/billing/documents/page/content?v=1", {
      "if-none-match": v1.headers.get("etag")!,
    });
    expect(cached.status).toBe(304);
    expect((await admin.get("/api/projects/billing/documents/page/content?v=9")).status).toBe(404);

    await admin.put("/api/projects/billing/documents/notes", { content: "# Notes", filename: "notes.md" });
    const md = await admin.get("/api/projects/billing/documents/notes/content");
    expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(md.headers.get("content-disposition")).toMatch(/^inline/);
  });

  it("stores binary content sent as base64", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
    const r = await admin.put("/api/projects/billing/documents/logo", {
      content: png.toString("base64"),
      encoding: "base64",
      filename: "logo.png",
    });
    expect(r.body.document).toMatchObject({ type: "image", latest: { mimeType: "image/png", size: png.length } });
    const res = await env.app.request("http://localhost:8080/api/projects/billing/documents/logo/content", {
      headers: { cookie: admin.cookie! },
    });
    expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
    expect((await admin.put("/api/projects/billing/documents/bad", { content: "!!!", encoding: "base64" })).status).toBe(400);
  });

  it("enforces the size limit", async () => {
    const r = await admin.put("/api/projects/billing/documents/big", { content: "x".repeat(2000) });
    expect(r.status).toBe(413);
  });

  it("resolves references", async () => {
    await admin.put("/api/projects/billing/documents/spec", { content: "one" });
    await admin.put("/api/projects/billing/documents/spec", { content: "two" });
    const r = await admin.get("/api/resolve?ref=billing/spec@v1");
    expect(r.body.document).toMatchObject({ ref: "billing/spec", latestVersion: 2, version: { version: 1, ref: "billing/spec@v1" } });
    expect((await admin.get("/api/resolve?ref=billing/spec")).body.document.version.version).toBe(2);
    expect((await admin.get("/api/resolve?ref=billing/spec@v5")).status).toBe(404);
    expect((await admin.get("/api/resolve?ref=not a ref")).status).toBe(400);
  });

  it("soft-deletes and restores", async () => {
    await admin.put("/api/projects/billing/documents/gone", { content: "searchable words" });
    expect((await admin.delete("/api/projects/billing/documents/gone")).status).toBe(204);
    expect((await admin.get("/api/search?q=searchable")).body.items).toHaveLength(0);
    expect((await admin.get("/api/projects/billing/documents?deleted=true")).body.items).toHaveLength(1);
    expect((await admin.post("/api/projects/billing/documents/gone/restore")).status).toBe(200);
    expect((await admin.get("/api/search?q=searchable")).body.items).toHaveLength(1);
  });
});

describe("tags and search", () => {
  beforeEach(async () => {
    await admin.post("/api/projects", { name: "Billing", slug: "billing" });
    await admin.post("/api/projects", { name: "Onboarding", slug: "onboarding" });
    await admin.put("/api/projects/billing/documents/invoice-flow", {
      title: "Invoice flow",
      type: "mermaid",
      content: "graph TD; Customer-->Invoice",
      tags: ["client:acme", "diagram"],
    });
    await admin.put("/api/projects/onboarding/documents/welcome", {
      title: "Welcome email",
      type: "markdown",
      content: "Hello and welcome to the invoicing product",
      tags: ["client:acme"],
    });
    await admin.put("/api/projects/onboarding/documents/checklist", {
      title: "Checklist",
      content: "steps to finish setup",
      tags: ["status/final"],
    });
  });

  it("filters across projects by tag, type and text", async () => {
    const byTag = await admin.get("/api/search?tag=client:acme");
    expect(byTag.body.items.map((i: any) => i.ref).sort()).toEqual(["billing/invoice-flow", "onboarding/welcome"]);

    const twoTags = await admin.get("/api/search?tag=client:acme&tag=diagram");
    expect(twoTags.body.items.map((i: any) => i.ref)).toEqual(["billing/invoice-flow"]);

    expect((await admin.get("/api/search?type=markdown")).body.items.map((i: any) => i.slug)).toEqual(["welcome"]);

    const text = await admin.get("/api/search?q=invoic");
    expect(text.body.items.map((i: any) => i.slug).sort()).toEqual(["invoice-flow", "welcome"]);
    for (const item of text.body.items) {
      const matches = item.snippet.filter((s: any) => s.match).map((s: any) => s.text.toLowerCase());
      expect(matches.length).toBeGreaterThan(0);
      expect(matches.every((m: string) => m.startsWith("invoic"))).toBe(true);
    }

    const scoped = await admin.get("/api/projects/onboarding/documents?q=invoic");
    expect(scoped.body.items.map((i: any) => i.slug)).toEqual(["welcome"]);

    expect((await admin.get('/api/search?q="))')).body.items).toEqual([]);
    const paged = await admin.get("/api/search?limit=2");
    expect(paged.body.items).toHaveLength(2);
    expect(paged.body.nextOffset).toBe(2);
  });

  it("keeps snippet highlights exact when content contains markdown emphasis", async () => {
    await admin.put("/api/projects/billing/documents/notes", {
      type: "markdown",
      content: "Some **bold** words, then the **refund** policy and more **bold** text",
    });
    const r = await admin.get("/api/search?q=refund");
    const snippet = r.body.items[0].snippet as { text: string; match: boolean }[];
    expect(snippet.filter((s) => s.match)).toEqual([{ text: "refund", match: true }]);
    expect(snippet.map((s) => s.text).join("")).toContain("**refund** policy");
  });

  it("only shows tags and results the caller can see", async () => {
    const { client: bob } = await addUser(env.app, admin, "bob@example.com");
    expect((await bob.get("/api/search?tag=client:acme")).body.items).toEqual([]);
    expect((await bob.get("/api/tags")).body.tags).toEqual([]);
    expect((await bob.get("/api/search?project=billing")).status).toBe(404);

    // Tasks and comments are found through their documents, so they are hidden with them; saved searches are private.
    expect((await admin.post("/api/projects/billing/documents/invoice-flow/tasks", { title: "Chase the 100% refund_policy sign-off" })).status).toBe(201);
    expect((await admin.post("/api/projects/billing/documents/invoice-flow/comments", { body: "Legal wants the refund_policy reworded" })).status).toBe(201);
    const other = (await admin.get("/api/search/other?q=refund_policy")).body;
    expect([other.tasks.length, other.comments.length]).toEqual([1, 1]);
    expect(other.tasks[0].snippet.filter((p: any) => p.match)).toEqual([{ text: "refund_policy", match: true }]);
    expect((await admin.get("/api/search/other?q=refundXpolicy")).body.tasks).toEqual([]); // "_" is not a wildcard
    expect((await bob.get("/api/search/other?q=refund_policy")).body).toEqual({ tasks: [], comments: [], summaries: [] });
    const saved = (await admin.post("/api/searches", { name: "Refunds", query: "q=refund" })).body.search;
    expect((await bob.get("/api/searches")).body.searches).toEqual([]);
    expect((await bob.delete(`/api/searches/${saved.id}`)).status).toBe(404);
    expect((await admin.get("/api/searches")).body.searches).toEqual([saved]);

    const tags = await admin.get("/api/tags");
    expect(tags.body.tags[0]).toEqual({ name: "client:acme", count: 2 });
    expect((await admin.get("/api/tags?prefix=client")).body.tags).toHaveLength(1);
  });

  it("edits tags, including ones with / and :", async () => {
    const base = "/api/projects/onboarding/documents/checklist/tags";
    const removed = await admin.delete(`${base}/${encodeURIComponent("status/final")}`);
    expect(removed.status).toBe(200);
    expect(removed.body.document.tags).toEqual([]);

    await admin.post(base, { tags: ["Needs Review"] });
    const set = await admin.put(base, { tags: ["client:acme", "client:acme"] });
    expect(set.body.document.tags).toEqual(["client:acme"]);
    expect((await admin.post(base, { tags: ["bad tag!"] })).status).toBe(400);
  });

  it("renames and merges tags workspace-wide", async () => {
    await admin.patch("/api/tags/diagram", { name: "kind:diagram" });
    expect((await admin.get("/api/search?tag=kind:diagram")).body.items).toHaveLength(1);

    const merged = await admin.patch(`/api/tags/${encodeURIComponent("client:acme")}`, { name: "kind:diagram" });
    expect(merged.body).toEqual({ name: "kind:diagram", merged: true });
    expect((await admin.get("/api/search?tag=kind:diagram")).body.items).toHaveLength(2);
    expect((await admin.get("/api/search?tag=client:acme")).body.items).toHaveLength(0);
  });
});
