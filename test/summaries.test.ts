import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { summarizeNext } from "../src/services/summaries.js";
import { addUser, BASE, makeApp, setupAdmin, type Client } from "./helpers.js";

let env: ReturnType<typeof makeApp>;
afterEach(() => env.cleanup());

/** Stand-ins for the Claude API and a local OpenAI-style model server, recording the keys they see. */
let server: http.Server;
let base: string;
const keysUsed: { path: string; key: string | undefined }[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const key = ((req.headers["x-api-key"] as string | undefined) ?? req.headers.authorization)?.replace(/^Bearer /, "");
    keysUsed.push({ path: req.url ?? "", key });
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      res.setHeader("content-type", "application/json");
      if (key?.includes("bad")) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
      }
      if (req.url?.startsWith("/v1/models")) {
        const model = (id: string, line: string, low: boolean) => ({
          type: "model", id, display_name: id, line, lifecycle: "active",
          capabilities: { effort: { low: { supported: low } }, structured_outputs: { supported: true }, image_input: { supported: true } },
        });
        const data = [model("claude-opus-5-5", "opus", true), model("claude-haiku-5-5", "haiku", true), model("claude-haiku-4-5", "haiku", false)];
        return res.end(JSON.stringify({ data, has_more: false, first_id: null, last_id: null }));
      }
      if (req.url === "/v1/messages") {
        const formFill = body.includes('"output_config"') && body.includes('"format"');
        const text = formFill
          ? JSON.stringify({ title: "Marmalade", description: "A family recipe.", tags: ["recipes", "Bad Tag!"] })
          : "Grandmother's marmalade recipe, with Seville oranges.";
        return res.end(JSON.stringify({
          id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
          content: [{ type: "text", text }],
          usage: { input_tokens: 10, output_tokens: 10 },
        }));
      }
      // The local model: /v1/chat/completions
      res.end(JSON.stringify({ choices: [{ message: { content: "Notes on the harbour lighthouse repairs." } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_BASE_URL = base;
});
afterAll(() => {
  delete process.env.ANTHROPIC_BASE_URL;
  return new Promise<void>((r) => server.close(() => r()));
});

const long = (topic: string) => `${topic}. `.repeat(60);
const search = async (client: Client, q: string) =>
  ((await client.get(`/api/search?q=${encodeURIComponent(q)}`)).body.items as { ref: string }[]).map((d) => d.ref);

async function settled(client: Client, path: string) {
  for (let i = 0; i < 50; i++) {
    const s = (await client.get(path)).body.summary;
    if (!s.running) return s;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("summary never finished");
}

describe("summaries", () => {
  it("run on a person's own Claude key, which is checked, sealed and never sent back", async () => {
    env = makeApp();
    const { client: admin } = await setupAdmin(env.app);
    const { client: member } = await addUser(env.app, admin, "member@example.com");
    await admin.post("/api/projects", { name: "Pantry", visibility: "workspace" }); // member can only view
    await admin.post("/api/projects/pantry/documents", { slug: "recipe", content: long("Oranges, sugar and patience"), filename: "recipe.md" });

    expect((await member.put("/api/auth/me/claude", { apiKey: "sk-ant-bad-key-0000000000", model: "claude-haiku-5-5" })).status).toBe(400);
    // A login password the browser filled in is refused here, not sent to Anthropic.
    expect((await member.put("/api/auth/me/claude", { apiKey: "a-long-saved-login-password" })).status).toBe(400);
    expect(keysUsed.map((k) => k.key)).not.toContain("a-long-saved-login-password");
    const saved = await member.put("/api/auth/me/claude", { apiKey: "sk-ant-member-key-0001" });
    expect(saved.body.claude).toMatchObject({ configured: true, hint: "0001", model: "claude-haiku-5-5" });
    // A model that would reject our requests is neither listed nor accepted.
    expect((await member.get("/api/auth/me/claude/models")).body.models.map((m: any) => m.id)).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
    expect((await member.put("/api/auth/me/claude", { model: "claude-haiku-4-5" })).status).toBe(400);
    expect(saved.text + (await member.get("/api/auth/me")).text).not.toContain("sk-ant-member");
    const stored = env.ctx.db.prepare("SELECT sealed_key FROM claude_keys").get() as { sealed_key: string };
    expect(stored.sealed_key).not.toContain("member-key");

    // Viewing isn't enough to summarize, and nobody can spend someone else's key.
    expect((await member.post("/api/projects/pantry/documents/recipe/summary", { engine: "claude" })).status).toBe(403);
    expect((await admin.post("/api/projects/pantry/documents/recipe/summary", { engine: "claude" })).status).toBe(400);

    await admin.put("/api/auth/me/claude", { apiKey: "sk-ant-admin-key-0002", model: "claude-haiku-5-5" });
    expect((await admin.post("/api/projects/pantry/documents/recipe/summary", { engine: "claude" })).status).toBe(202);
    expect(await settled(admin, "/api/projects/pantry/documents/recipe/text")).toMatchObject({ state: "done", model: "claude-haiku-5-5" });
    expect(keysUsed.filter((k) => k.path === "/v1/messages").map((k) => k.key)).toEqual(["sk-ant-admin-key-0002"]);
    // One run on another model the key can use; not on one that would reject the request.
    expect((await admin.post("/api/projects/pantry/documents/recipe/summary", { engine: "claude", model: "claude-haiku-4-5" })).status).toBe(400);
    expect((await admin.post("/api/projects/pantry/documents/recipe/summary", { engine: "claude", model: "claude-opus-5-5" })).status).toBe(202);
    expect(await settled(admin, "/api/projects/pantry/documents/recipe/text")).toMatchObject({ state: "done", model: "claude-opus-5-5" });
    expect((await admin.get("/api/auth/me")).body.claude.model).toBe("claude-haiku-5-5");
    // The run menu keeps only models the key can use.
    const menu = await admin.put("/api/auth/me/claude", { menuModels: ["claude-opus-5-5", "claude-haiku-4-5"] });
    expect(menu.body.claude.menuModels).toEqual(["claude-opus-5-5"]);
    expect(await search(member, "seville")).toEqual(["pantry/recipe"]);

    // A draft is filled in the background, without overwriting what the person typed.
    await admin.post("/api/projects/pantry/documents", {
      slug: "jam", title: "Mum's jam", content: long("Plums and sugar"), filename: "jam.md", draft: true, autofill: "claude",
    });
    for (let i = 0; i < 50 && (await admin.get("/api/activity")).body.activity.some((a: any) => a.state === "running"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await admin.get("/api/activity")).body.activity[0]).toMatchObject({ kind: "draft", state: "done" });
    const jam = (await admin.get("/api/projects/pantry/documents/jam")).body.document;
    expect(jam).toMatchObject({ title: "Mum's jam", description: "A family recipe.", tags: ["recipes"], draft: true });
    await admin.patch("/api/projects/pantry/documents/jam", { draft: false });
    expect((await admin.get("/api/projects/pantry/documents/jam")).body.document.draft).toBe(false);

    // A draft is private to its author until published: nobody else in the project finds or opens it.
    const { client: other } = await addUser(env.app, admin, "other@example.com");
    await member.post("/api/projects", { name: "Larder", visibility: "workspace" });
    await member.post("/api/projects/larder/documents", { slug: "chutney", title: "Chutney", content: long("Apples and vinegar"), tags: ["secret-tag"], draft: true });
    await member.post("/api/projects/larder/documents/chutney/tasks", { title: "Buy jars" });
    const listed = async (c: Client) => ((await c.get("/api/projects/larder/documents")).body.items as { slug: string }[]).map((d) => d.slug);
    expect(await listed(member)).toEqual(["chutney"]);
    expect(await listed(other)).toEqual([]);
    expect((await other.get("/api/projects/larder/documents/chutney")).status).toBe(404);
    expect((await other.get("/api/projects/larder/documents/chutney/content")).status).toBe(404);
    expect(await search(other, "vinegar")).toEqual([]);
    expect((await other.get("/api/projects/larder/tasks")).body.tasks).toEqual([]);
    expect((await other.get("/api/tags")).text).not.toContain("secret-tag");
    expect((await other.get("/api/projects/larder")).body.project.documentCount).toBe(0);
    await member.patch("/api/projects/larder/documents/chutney", { draft: false });
    expect(await listed(other)).toEqual(["chutney"]);
    // Publishing is one-way: making it a draft again would hide it from everyone but its author.
    expect((await member.patch("/api/projects/larder/documents/chutney", { draft: true })).status).toBe(400);

    // Form suggestions are private to whoever asked.
    const job = await member.post("/api/suggestions", { content: "Shopping list", engine: "claude", model: "claude-opus-5-5" });
    expect(job.status).toBe(202);
    expect((await member.post("/api/suggestions", { content: "Shopping list", engine: "claude", model: "claude-haiku-4-5" })).status).toBe(400);
    expect((await admin.get(`/api/suggestions/${job.body.id}`)).status).toBe(404);
  });

  it("can be written by anyone's Claude through MCP, only where they can edit; the local model does the rest", async () => {
    env = makeApp({ llm: { url: base, model: "local-model", visionModel: "local-model" } });
    const { client: admin } = await setupAdmin(env.app);
    const { client: member } = await addUser(env.app, admin, "member@example.com");
    await admin.post("/api/projects", { name: "Harbour", visibility: "workspace" }); // member can only view
    await admin.post("/api/projects/harbour/documents", { slug: "repairs", content: long("Lighthouse lamp and stairs"), filename: "repairs.txt" });
    await member.post("/api/projects", { name: "Garden" });
    await member.post("/api/projects/garden/documents", { slug: "plan", content: long("Beds, paths and a pond"), filename: "plan.txt" });
    const token = (await member.post("/api/auth/tokens", { name: "claude" })).body.token as string;

    const mcp = async (name: string, args: unknown) => {
      const res = await env.app.request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return ((await res.json()) as any).result;
    };
    const next = await mcp("next_document_to_summarize", {});
    expect(next.structuredContent.document).toMatchObject({ ref: "garden/plan", filename: "plan.txt", more: false });
    expect((await mcp("save_summary", { ref: "harbour/repairs", summary: "Defaced." })).isError).toBe(true);
    expect((await mcp("save_summary", { ref: "garden/plan", summary: "A plan for a koi pond.", model: "Claude Opus 5.5" })).isError).toBeUndefined();
    expect((await mcp("get_document", { ref: "garden/plan" })).structuredContent).toMatchObject({
      summary: "A plan for a koi pond.",
      summaryBy: "Claude Opus 5.5 via MCP",
    });
    expect(await search(member, "koi")).toEqual(["garden/plan"]);

    // A newer summary takes over, and the earlier one can be put back; only a summary of this file, by an editor.
    await mcp("save_summary", { ref: "garden/plan", summary: "A plan for a vegetable plot." });
    expect(await search(member, "koi")).toEqual([]);
    const history = async () => (await member.get("/api/projects/garden/documents/plan/text")).body.summaryHistory;
    const [koi, plot] = (await history()).versions;
    expect((await history()).current).toBe(plot.id);
    expect((await member.put("/api/projects/garden/documents/plan/summary", { id: koi.id })).status).toBe(204);
    expect(await history()).toMatchObject({ current: koi.id, versions: [{ summary: "A plan for a koi pond." }, { summary: "A plan for a vegetable plot." }] });
    expect(await search(member, "koi")).toEqual(["garden/plan"]);
    expect((await member.put("/api/projects/harbour/documents/repairs/summary", { id: koi.id })).status).toBe(403);
    expect((await admin.put("/api/projects/harbour/documents/repairs/summary", { id: koi.id })).status).toBe(404);

    // An editor's own wording becomes one more version, in use and searchable; the earlier ones stay. Viewers can't.
    expect((await member.patch("/api/projects/harbour/documents/repairs/summary", { summary: "Defaced." })).status).toBe(403);
    expect((await member.patch("/api/projects/garden/documents/plan/summary", { summary: "A plan for a rose bed." })).body.summary).toMatchObject({ byHand: true, model: "member" });
    expect((await history()).versions).toMatchObject([{ byHand: false }, { byHand: false }, { summary: "A plan for a rose bed.", byHand: true }]);
    expect(await search(member, "rose")).toEqual(["garden/plan"]);

    // Harbour's document is visible to the member but not theirs to edit, so it is never offered.
    expect((await mcp("next_document_to_summarize", {})).structuredContent).toMatchObject({ done: true });

    // The local model picks up what is left, and only that.
    expect(await summarizeNext(env.ctx)).toBe(true);
    expect(await summarizeNext(env.ctx)).toBe(false);
    expect((await admin.get("/api/projects/harbour/documents/repairs/text")).body.summary).toMatchObject({ state: "done", model: "local-model" });
  });
});
