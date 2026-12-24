import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { embeddingStatus, indexPending } from "../src/services/embeddings.js";
import { addUser, makeApp, setupAdmin } from "./helpers.js";

/**
 * A stand-in for Ollama's OpenAI-compatible /v1/embeddings: words map onto a few
 * "concept" dimensions, so "billing" lands near "invoice" without sharing a word.
 */
const CONCEPTS = [
  ["invoice", "invoices", "billing", "payment", "receipt"],
  ["login", "signin", "password", "auth"],
  ["diagram", "flowchart", "chart"],
];
function vector(text: string): number[] {
  const v = new Array<number>(16).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    const c = CONCEPTS.findIndex((g) => g.includes(word));
    if (c >= 0) v[c]! += 1;
    else v[3 + (word.length % 13)]! += 0.05; // faint noise for every other word
  }
  return v;
}

let server: http.Server;
let embedUrl: string;
let calls = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls++;
      const { input } = JSON.parse(body) as { input: string[] };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: vector(t) })) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  embedUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

let env: ReturnType<typeof makeApp>;
afterEach(() => env.cleanup());

const search = async (client: { get: (u: string) => Promise<{ body: any }> }, q: string) =>
  (await client.get(`/api/search?q=${encodeURIComponent(q)}`)).body.items as { ref: string; match: string }[];

describe("semantic search", () => {
  it("finds documents by meaning, within what the user may see, and re-embeds on change", async () => {
    env = makeApp({ embeddings: { url: embedUrl, model: "test-model" } });
    const { client: admin } = await setupAdmin(env.app);
    const { client: member } = await addUser(env.app, admin, "m@example.com");
    await admin.post("/api/projects", { name: "Team", visibility: "workspace" });
    await admin.post("/api/projects", { name: "Private" });
    await admin.put("/api/projects/team/documents/invoice", { title: "Invoice template", type: "markdown", content: "Line items, totals and a receipt footer." });
    await admin.put("/api/projects/team/documents/auth", { title: "Auth flow", type: "markdown", content: "Login screen with password reset." });
    await admin.put("/api/projects/private/documents/payroll", { title: "Payroll invoice", type: "text", content: "Payment run for staff." });

    expect(embeddingStatus(env.ctx)).toMatchObject({ enabled: true, pending: 3, indexed: 0 });
    expect(await indexPending(env.ctx)).toBe(3);
    expect(embeddingStatus(env.ctx)).toMatchObject({ pending: 0, indexed: 3 });

    // No document contains "billing": these are matches by meaning only.
    expect(await search(member, "billing")).toEqual([expect.objectContaining({ ref: "team/invoice", match: "meaning" })]);
    expect((await search(admin, "billing")).map((i) => i.ref).sort()).toEqual(["private/payroll", "team/invoice"]);
    // A keyword hit that is also close in meaning is marked as both.
    expect((await search(member, "invoice"))[0]).toMatchObject({ ref: "team/invoice", match: "both" });
    // Unrelated queries find nothing, rather than the nearest documents.
    expect(await search(member, "flowchart")).toEqual([]);

    // Editing marks the document for re-embedding; unchanged ones are left alone.
    await admin.patch("/api/projects/team/documents/auth", { description: "Flowchart diagram, with a chart of each step" });
    expect(embeddingStatus(env.ctx)).toMatchObject({ pending: 1 });
    const before = calls;
    expect(await indexPending(env.ctx)).toBe(1);
    expect(calls).toBe(before + 1);
    expect((await search(member, "flowchart")).map((i) => i.ref)).toEqual(["team/auth"]);
  });

  it("falls back to keyword search when the embeddings server is unreachable", async () => {
    env = makeApp({ embeddings: { url: "http://127.0.0.1:9", model: "test-model" } });
    const { client: admin } = await setupAdmin(env.app);
    await admin.post("/api/projects", { name: "Team" });
    await admin.put("/api/projects/team/documents/invoice", { title: "Invoice template", type: "text", content: "Totals" });
    await expect(indexPending(env.ctx)).rejects.toThrow();
    expect(embeddingStatus(env.ctx)).toMatchObject({ pending: 1, indexed: 0 });
    expect(await search(admin, "invoice")).toEqual([expect.objectContaining({ ref: "team/invoice", match: "keyword" })]);
  });
});
