import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { extractNext } from "../src/services/extract.js";
import { addUser, BASE, makeApp, setupAdmin, type Client } from "./helpers.js";

let env: ReturnType<typeof makeApp>;
afterEach(() => env.cleanup());

/** POST /api/uploads with a raw body, as the browser and CLI send it. */
async function upload(client: Client, bytes: Uint8Array) {
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (client.token) headers.authorization = `Bearer ${client.token}`;
  if (client.cookie) Object.assign(headers, { cookie: client.cookie, origin: BASE });
  const res = await env.app.request(`${BASE}/api/uploads`, { method: "POST", headers, body: bytes });
  return { status: res.status, body: (await res.json()) as any };
}

/** A minimal zip (deflated entries), enough to stand for a .docx. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const packed = deflateRawSync(data);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(n.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, n, packed);
    central.push(entry, n);
    offset += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** A tenth of a second of 16 kHz mono tone. */
function wav(): Buffer {
  const samples = 1600;
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), 44 + i * 2);
  return b;
}

const search = async (client: Client, q: string) =>
  ((await client.get(`/api/search?q=${encodeURIComponent(q)}`)).body.items as { ref: string }[]).map((d) => d.ref);

describe("uploads", () => {
  it("stream to disk within the limit, and only their uploader can save them, once", async () => {
    env = makeApp({ maxDocumentBytes: 1000 });
    const { client: admin } = await setupAdmin(env.app);
    const { client: member } = await addUser(env.app, admin, "member@example.com");
    await admin.post("/api/projects", { name: "Files", visibility: "workspace" });
    await member.post("/api/projects", { name: "Mine" });

    // Over the limit: refused, and nothing is left behind on disk.
    expect((await upload(admin, new Uint8Array(1500))).status).toBe(413);
    expect([...env.ctx.blobs.list()]).toHaveLength(0);

    const bytes = Uint8Array.from({ length: 600 }, (_, i) => i % 251);
    const up = await upload(admin, bytes);
    expect(up.status).toBe(201);

    // A pending upload's file survives storage cleanup.
    expect((await admin.post("/api/admin/storage/cleanup", { dryRun: true })).body.blobs).toBe(0);

    // Someone else can't save it, even into their own project.
    expect((await member.post("/api/projects/mine/documents", { title: "Stolen", upload: up.body.upload })).status).toBe(404);

    const saved = await admin.post("/api/projects/files/documents", { slug: "data", upload: up.body.upload, filename: "data.bin" });
    expect(saved.status).toBe(201);
    expect(saved.body.document.latest.size).toBe(600);
    // Used up.
    expect((await admin.post("/api/projects/files/documents", { title: "Again", upload: up.body.upload })).status).toBe(404);

    const range = await env.app.request(`${BASE}/api/projects/files/documents/data/content`, {
      headers: { cookie: admin.cookie!, range: "bytes=100-109" },
    });
    expect(range.status).toBe(206);
    expect([...new Uint8Array(await range.arrayBuffer())]).toEqual([...bytes.subarray(100, 110)]);

    // A read-only token can't upload.
    const ro = (await admin.post("/api/auth/tokens", { name: "ro", readOnly: true })).body.token as string;
    expect((await upload({ token: ro, cookie: null } as Client, bytes)).status).toBe(403);
  });
});

describe("text inside files", () => {
  it("makes Office documents searchable by their contents", async () => {
    env = makeApp();
    const { client } = await setupAdmin(env.app);
    await client.post("/api/projects", { name: "Garden" });
    const docx = zip({
      "[Content_Types].xml": "<Types/>",
      "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Minutes &amp; notes</w:t></w:r></w:p><w:p><w:r><w:t>Plant tulips by the fence</w:t></w:r></w:p></w:body></w:document>",
    });
    await client.post("/api/projects/garden/documents", { slug: "minutes", content: docx.toString("base64"), encoding: "base64", filename: "minutes.docx" });

    expect(await search(client, "tulips")).toEqual([]);
    expect(await extractNext(env.ctx, "documents")).toBe(true);
    expect(await search(client, "tulips")).toEqual(["garden/minutes"]);
    const text = (await client.get("/api/projects/garden/documents/minutes/text")).body;
    expect(text).toMatchObject({ state: "done", method: "office", text: "Minutes & notes\nPlant tulips by the fence" });
  });

  const hasFfmpeg = !spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).error;

  describe.skipIf(!hasFfmpeg)("recordings", () => {
    let server: http.Server;
    let url: string;
    let requests = 0;
    beforeAll(async () => {
      server = http.createServer((req, res) => {
        requests++;
        req.resume().on("end", () => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ text: "The pelican crossed the harbour." }));
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/audio/transcriptions`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    it("are transcribed, and a playlist can't make ffmpeg read other files on the server", async () => {
      env = makeApp({ transcription: { url, model: "whisper-1" } });
      const { client } = await setupAdmin(env.app);
      await client.post("/api/projects", { name: "Calls" });
      await client.post("/api/projects/calls/documents", { slug: "memo", content: wav().toString("base64"), encoding: "base64", filename: "memo.wav" });
      // A playlist naming a file beside it in the blob store: ffmpeg's own "safe" mode allows
      // that, so only the demuxer whitelist stops it being read and transcribed.
      const evil = await client.post("/api/projects/calls/documents", { slug: "evil", content: "ffconcat version 1.0\nfile 'neighbour'\n", filename: "evil.mp4" });
      fs.writeFileSync(path.join(path.dirname(env.ctx.blobs.pathFor(evil.body.document.latest.sha256)), "neighbour"), wav());

      while (await extractNext(env.ctx, "media"));
      expect(requests).toBe(1);
      expect(await search(client, "pelican")).toEqual(["calls/memo"]);
      expect((await client.get("/api/projects/calls/documents/evil/text")).body).toMatchObject({ state: "failed" });
    });
  });
});
