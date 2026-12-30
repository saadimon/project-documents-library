import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASE, Client, makeApp, setupAdmin } from "./helpers.js";

let env: ReturnType<typeof makeApp>;
let token: string;
let readOnlyToken: string;

beforeEach(async () => {
  env = makeApp();
  const { client } = await setupAdmin(env.app);
  token = (await client.post("/api/auth/tokens", { name: "mcp" })).body.token;
  readOnlyToken = (await client.post("/api/auth/tokens", { name: "ro", readOnly: true })).body.token;
});
afterEach(() => env.cleanup());

let nextId = 1;
async function rpc(method: string, params: unknown = {}, opts: { token?: string | null; headers?: Record<string, string> } = {}) {
  const t = opts.token === undefined ? token : opts.token;
  const res = await env.app.request(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(t ? { authorization: `Bearer ${t}` } : {}),
      ...opts.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) };
}

async function call(name: string, args: unknown, t?: string) {
  const r = await rpc("tools/call", { name, arguments: args }, { token: t });
  expect(r.status).toBe(200);
  return r.body;
}
const data = (r: any) => JSON.parse(r.result.content[0].text);

describe("MCP endpoint", () => {
  it("requires a valid token and rejects foreign origins", async () => {
    expect((await rpc("ping", {}, { token: null })).status).toBe(401);
    expect((await rpc("ping", {}, { token: "pdl_nope" })).status).toBe(401);
    // A browser session cookie is not enough: MCP accepts only bearer tokens.
    expect((await rpc("ping", {}, { token: null, headers: { cookie: "pdl_session=x" } })).status).toBe(401);
    expect((await rpc("ping", {}, { headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  it("negotiates the protocol version and lists tools with JSON Schemas", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.body.result.protocolVersion).toBe("2025-06-18");
    expect(init.body.result.capabilities).toEqual({ tools: { listChanged: false } });
    const future = await rpc("initialize", { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(future.body.result.protocolVersion).toBe("2025-11-25");

    const notification = await env.app.request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notification.status).toBe(202);

    const list = await rpc("tools/list");
    const names = list.body.result.tools.map((t: any) => t.name);
    expect(names).toEqual(["list_projects", "create_project", "save_document", "search_documents", "get_document", "next_document_to_summarize", "save_summary", "list_tasks", "add_tasks", "update_task", "tag_document", "comment_on_document", "list_tags"]);
    const save = list.body.result.tools.find((t: any) => t.name === "save_document");
    expect(save.inputSchema).toMatchObject({ type: "object", required: ["project", "content"] });
  });

  it("saves, versions, finds, reads and tags documents", async () => {
    expect(data(await call("create_project", { name: "Billing", slug: "billing" })).slug).toBe("billing");

    const v1 = data(await call("save_document", { project: "billing", title: "Pricing page", type: "html", content: "<h1>Plans</h1>", tags: ["status:draft"] }));
    expect(v1).toMatchObject({ ref: "billing/pricing-page", version: 1, created: true });
    const v2 = data(await call("save_document", { project: "billing", slug: "pricing-page", content: "<h1>Plans and pricing</h1>", message: "retitle" }));
    expect(v2).toMatchObject({ version: 2, created: false, pinnedRef: "billing/pricing-page@v2" });

    const found = data(await call("search_documents", { query: "pricing" }));
    expect(found.results[0]).toMatchObject({ ref: "billing/pricing-page", latestVersion: 2 });

    const old = data(await call("get_document", { ref: "billing/pricing-page@v1" }));
    expect(old).toMatchObject({ version: 1, latestVersion: 2, content: "<h1>Plans</h1>" });

    const tagged = data(await call("tag_document", { ref: "billing/pricing-page", add: ["status:final"], remove: ["status:draft"] }));
    expect(tagged.tags).toEqual(["status:final"]);
  });

  it("reports failures as tool errors the model can act on", async () => {
    await call("create_project", { name: "Billing", slug: "billing" });

    const readOnly = await call("save_document", { project: "billing", title: "X", content: "x" }, readOnlyToken);
    expect(readOnly.result).toMatchObject({ isError: true });
    expect(readOnly.result.content[0].text).toMatch(/read-only/);

    const invalid = await call("save_document", { project: "billing" });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.result.content[0].text).toMatch(/content/);

    const missing = await call("get_document", { ref: "billing/nope" });
    expect(missing.result.content[0].text).toBe("Document not found");

    expect((await rpc("tools/call", { name: "nope", arguments: {} })).body.error.code).toBe(-32602);
    expect((await rpc("resources/list")).body.error.code).toBe(-32601);
  });
});
