import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addUser, Client, makeApp, setupAdmin } from "./helpers.js";

const PREVIEW = "http://localhost:8081";
let env: ReturnType<typeof makeApp>;
let admin: Client;
afterEach(() => env.cleanup());
beforeEach(async () => {
  env = makeApp({ previewUrl: PREVIEW });
  admin = (await setupAdmin(env.app)).client;
  await admin.post("/api/projects", { name: "Site" });
  await admin.put("/api/projects/site/documents/page", { title: 'Launch <script>alert(1)</script>', type: "html", content: "<h1>v1</h1>" });
});

const page = (url: string) => env.preview.request(url);
const A = "/api/projects/site/documents/page";

describe("share links", () => {
  it("need editor access, follow or pin versions, and stop working when revoked, expired or deleted", async () => {
    const { client: viewer, user } = await addUser(env.app, admin, "v@example.com");
    await admin.put(`/api/projects/site/members/${user.id}`, { role: "viewer" });
    expect((await viewer.post(`${A}/shares`, {})).status).toBe(403);
    expect((await viewer.get(`${A}/shares`)).status).toBe(403);

    const latest = (await admin.post(`${A}/shares`, {})).body.share;
    const pinned = (await admin.post(`${A}/shares`, { version: 1 })).body.share;
    expect(latest.url.startsWith(`${PREVIEW}/s/`)).toBe(true);

    // The outer page is ours: escaped, script-free, never cached or indexed.
    const outer = await page(latest.url);
    expect(outer.status).toBe(200);
    const html = await outer.text();
    expect(html).toContain("Launch &lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(outer.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(outer.headers.get("cache-control")).toBe("no-store");
    expect(outer.headers.get("x-robots-tag")).toContain("noindex");
    // The document itself renders sandboxed, framed only by its share page.
    const inner = await page(`${latest.url}/view`);
    expect(inner.headers.get("content-security-policy")).toMatch(/^sandbox allow-scripts.*frame-ancestors 'self'$/);
    expect(await inner.text()).toBe("<h1>v1</h1>");
    expect((await page(`${latest.url}/raw`)).headers.get("content-disposition")).toMatch(/^attachment/);

    await admin.put(`${A}`, { content: "<h1>v2</h1>" });
    expect(await (await page(`${latest.url}/view`)).text()).toBe("<h1>v2</h1>");
    expect(await (await page(`${pinned.url}/view`)).text()).toBe("<h1>v1</h1>");
    const listed = (await admin.get(`${A}/shares`)).body.shares;
    expect(listed.find((s: { id: string }) => s.id === latest.id).viewCount).toBe(1);

    expect((await admin.delete(`${A}/shares/${pinned.id}`)).status).toBe(204);
    expect((await page(pinned.url)).status).toBe(404);
    expect((await page(`${pinned.url}/raw`)).status).toBe(404);

    const expiring = (await admin.post(`${A}/shares`, { expiresInDays: 1 })).body.share;
    env.ctx.db.prepare("UPDATE share_links SET expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", expiring.id);
    expect((await page(expiring.url)).status).toBe(404);

    expect((await admin.delete(A)).status).toBe(204);
    expect((await page(latest.url)).status).toBe(404);
    expect((await page(`${PREVIEW}/s/not-a-real-token-not-a-real-tokn`)).status).toBe(404);
  });
});

describe("comments", () => {
  it("viewers discuss; only authors edit; authors and owners delete; read-only tokens only read", async () => {
    const { client: viewer, user: viewerUser } = await addUser(env.app, admin, "v@example.com");
    const { client: other, user: otherUser } = await addUser(env.app, admin, "o@example.com");
    for (const id of [viewerUser.id, otherUser.id]) await admin.put(`/api/projects/site/members/${id}`, { role: "viewer" });

    const posted = await viewer.post(`${A}/comments`, { body: "  Button text is cut off  " });
    expect(posted.status).toBe(201);
    expect(posted.body.comment).toMatchObject({ body: "Button text is cut off", version: 1, canEdit: true, canDelete: true });
    const id = posted.body.comment.id;
    expect((await viewer.post(`${A}/comments`, { body: "   " })).status).toBe(400);

    expect((await other.patch(`${A}/comments/${id}`, { body: "hijack" })).status).toBe(403);
    expect((await other.delete(`${A}/comments/${id}`)).status).toBe(403);
    expect((await viewer.patch(`${A}/comments/${id}`, { body: "Button text is cut off on mobile" })).body.comment.editedAt).not.toBeNull();

    const ro = new Client(env.app, (await viewer.post("/api/auth/tokens", { name: "ro", readOnly: true })).body.token);
    expect((await ro.get(`${A}/comments`)).body.comments).toHaveLength(1);
    expect((await ro.post(`${A}/comments`, { body: "nope" })).status).toBe(403);

    // A project owner (here the admin) can moderate, and that is audited.
    expect((await admin.delete(`${A}/comments/${id}`)).status).toBe(204);
    const audit = (await admin.get("/api/admin/audit")).body.entries;
    expect(audit[0]).toMatchObject({ action: "comment.delete" });

    // Private projects stay invisible: an outsider's comment request is a 404, not a 403.
    await admin.post("/api/projects", { name: "Secret" });
    await admin.put("/api/projects/secret/documents/x", { content: "x", type: "text" });
    expect((await other.post("/api/projects/secret/documents/x/comments", { body: "hi" })).status).toBe(404);
  });

  it("watchers and people named in a comment are told, and only about what they can open", async () => {
    const { client: watcher, user } = await addUser(env.app, admin, "wendy@example.com");
    const { client: outsider } = await addUser(env.app, admin, "omar@example.com");
    await admin.put(`/api/projects/site/members/${user.id}`, { role: "viewer" });
    expect((await outsider.put("/api/projects/site/watch", { watching: true })).status).toBe(404);
    expect((await watcher.put("/api/projects/site/watch", { document: "page", watching: true })).body).toEqual({ project: false, document: true, email: null });

    await admin.put(A, { type: "html", content: "<h1>v2</h1>" });
    // Naming someone outside the project tells them nothing, and nobody is told of their own comment.
    await admin.post(`${A}/comments`, { body: "Ready, @omar and @Admin?" });
    await watcher.post(`${A}/comments`, { body: "Looks good @admin" });
    const told = async (c: Client) => (await c.get("/api/notifications")).body;
    expect((await told(watcher)).notifications.map((n: any) => n.kind).sort()).toEqual(["comment", "version"]);
    expect((await told(outsider)).notifications).toEqual([]);
    const mine = await told(admin);
    expect(mine).toMatchObject({ unread: 1, notifications: [{ kind: "mention", by: "wendy", excerpt: "Looks good @admin" }] });
    // Only its owner marks a notification read.
    await watcher.post("/api/notifications/read", { ids: [mine.notifications[0].id] });
    expect((await told(admin)).unread).toBe(1);

    // Leaving the project hides what was said in it.
    await admin.delete(`/api/projects/site/members/${user.id}`);
    expect(await told(watcher)).toEqual({ notifications: [], unread: 0 });
  });
});
