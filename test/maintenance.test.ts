import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import type { Ctx } from "../src/services/context.js";
import { BlobStore } from "../src/storage/blobs.js";
import { addUser, BASE, Client, makeApp, setupAdmin } from "./helpers.js";

let env: ReturnType<typeof makeApp>;
const extra: (() => void)[] = [];
afterEach(() => {
  env?.cleanup();
  for (const f of extra.splice(0)) f();
});

describe("storage maintenance", () => {
  it("system report, cleanup and backup are admin-only", async () => {
    env = makeApp();
    const { client: admin } = await setupAdmin(env.app);
    const { client: member } = await addUser(env.app, admin, "m@example.com");
    expect((await member.get("/api/admin/system")).status).toBe(403);
    expect((await member.post("/api/admin/storage/cleanup", { dryRun: true })).status).toBe(403);
    expect((await member.get("/api/admin/backup")).status).toBe(403);
    expect((await new Client(env.app).get("/api/admin/backup")).status).toBe(401);

    const ro = (await admin.post("/api/auth/tokens", { name: "cron", readOnly: true })).body.token;
    const roClient = new Client(env.app, ro);
    expect((await roClient.post("/api/admin/storage/cleanup", { dryRun: true })).status).toBe(403);
    // A read-only admin token can still take backups, so cron jobs need no write access.
    expect((await roClient.get("/api/admin/backup")).status).toBe(200);
  });

  it("cleanup removes only unreferenced blobs, and a backup restores a working instance", async () => {
    env = makeApp();
    const { client: admin } = await setupAdmin(env.app);
    for (const name of ["keep", "gone"]) await admin.post("/api/projects", { name });
    await admin.put("/api/projects/keep/documents/notes", { content: "kept text", type: "text" });
    await admin.put("/api/projects/keep/documents/shared", { content: "same bytes", type: "text" });
    await admin.put("/api/projects/gone/documents/shared", { content: "same bytes", type: "text" });
    await admin.put("/api/projects/gone/documents/orphan", { content: "only here", type: "text" });
    expect((await admin.delete("/api/projects/gone?confirm=gone")).status).toBe(204);

    const dry = await admin.post("/api/admin/storage/cleanup", { dryRun: true });
    expect(dry.body).toMatchObject({ dryRun: true, blobs: 1 });
    expect((await admin.get("/api/admin/system")).body.storage.unreferencedCount).toBe(1);

    expect((await admin.post("/api/admin/storage/cleanup", {})).body).toMatchObject({ dryRun: false, blobs: 1 });
    expect((await admin.get("/api/admin/system")).body.storage).toMatchObject({ unreferencedCount: 0, blobCount: 2 });
    // The blob shared with the deleted project is still referenced, so it stays.
    expect((await admin.get("/api/projects/keep/documents/shared/content")).text).toBe("same bytes");

    // Back up while running, then restore into an empty directory and read through the API.
    const res = await env.app.request(`${BASE}/api/admin/backup`, { headers: { cookie: admin.cookie! } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="project-documents-backup-.*\.tar\.gz"/);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "pdl-restore-"));
    extra.push(() => fs.rmSync(work, { recursive: true, force: true }));
    const archive = path.join(work, "backup.tar.gz");
    fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
    const restored = path.join(work, "data");
    fs.mkdirSync(restored);
    execFileSync("tar", ["-xzf", archive, "-C", restored]);
    expect(JSON.parse(fs.readFileSync(path.join(restored, "backup.json"), "utf8"))).toMatchObject({ format: 1, blobs: 2 });

    const db = openDb(restored);
    extra.unshift(() => db.close());
    const ctx: Ctx = { db, blobs: new BlobStore(restored), config: loadConfig({ dataDir: restored, baseUrl: BASE }) };
    expect(ctx.config.secretKey).toBe(env.ctx.config.secretKey);
    const app = createApp(ctx);
    const login = new Client(app);
    expect((await login.post("/api/auth/login", { email: "admin@example.com", password: "correct horse battery" })).status).toBe(200);
    expect((await login.get("/api/projects/keep/documents/notes/content")).text).toBe("kept text");
    expect((await login.get("/api/projects/keep/documents/shared/content")).text).toBe("same bytes");
    expect((await login.get("/api/projects/gone")).status).toBe(404);
  });
});
