import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { AppError } from "../lib/errors.js";
import type { Actor, Ctx } from "../services/context.js";
import { authenticateAccessToken } from "../services/oauth.js";
import { authenticateToken } from "../services/users.js";
import { WithImages, tools, type Tool } from "./tools.js";

/**
 * MCP over Streamable HTTP, stateless and JSON-only: every POST carries one JSON-RPC
 * message (or a batch, for older clients) and gets a JSON response. There are no
 * sessions or server-initiated streams, so GET returns 405 as the spec allows.
 *
 * Auth is a personal API token (Authorization: Bearer pdl_...). Tools call the same
 * services as the REST API, which enforce project access and read-only tokens.
 */

export const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_VERSIONS = [LATEST_PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BATCH = 20;

const INSTRUCTIONS = `This server is a team library of documents (PDFs, Office files, images, recordings, web pages, Markdown, diagrams, code), organized by project.
- Every document has a reference "project/slug"; "project/slug@v3" pins a version.
- Save finished documents with save_document. Saving again with the same project and slug records a new version, so reuse the slug when you revise something.
- Call list_projects first to pick the project; call list_tags to reuse existing tags (e.g. "status:draft", "client:acme") instead of inventing near-duplicates.
- Use search_documents to find earlier work and get_document to read it before revising. get_document includes people's comments: address them when you revise, and reply with comment_on_document.`;

type Id = string | number;
interface Request {
  jsonrpc: "2.0";
  id: Id;
  method: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: Id | null, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });
const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });

function httpError(status: 400 | 401 | 403 | 405 | 406 | 413 | 415, message: string, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(rpcError(null, -32000, message)), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const isRequest = (m: unknown): m is Request => {
  const r = m as Partial<Request>;
  return (
    !!r &&
    r.jsonrpc === "2.0" &&
    typeof r.method === "string" &&
    (typeof r.id === "string" || typeof r.id === "number")
  );
};
const isNotificationOrResponse = (m: unknown) => {
  const r = m as { jsonrpc?: string; id?: unknown; method?: unknown; result?: unknown; error?: unknown };
  return !!r && r.jsonrpc === "2.0" && (r.id === undefined ? typeof r.method === "string" : "result" in r || "error" in r);
};

function describeTool(t: Tool) {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: z.toJSONSchema(t.input, { io: "input" }),
    annotations: t.annotations,
  };
}

/** Runs a tool. Failures the model can act on come back as isError results, not protocol errors. */
async function callTool(ctx: Ctx, actor: Actor, params: Record<string, unknown> | undefined) {
  const tool = tools.find((t) => t.name === params?.name);
  if (!tool) return { error: { code: -32602, message: `Unknown tool: ${String(params?.name)}` } };
  const toolError = (message: string) => ({ result: { content: [{ type: "text", text: message }], isError: true } });

  const parsed = tool.input.safeParse(params?.arguments ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");
    return toolError(`Invalid arguments for ${tool.name}: ${issues}`);
  }
  try {
    const value = await tool.run(ctx, actor, parsed.data);
    if (value instanceof WithImages) {
      return {
        result: {
          content: [
            { type: "text", text: JSON.stringify(value.value, null, 2) },
            ...value.images.map((i) => ({ type: "image", data: i.data.toString("base64"), mimeType: i.mime })),
          ],
          structuredContent: value.value,
        },
      };
    }
    return {
      result: {
        content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
        ...(typeof value === "object" && value !== null && !Array.isArray(value) ? { structuredContent: value } : {}),
      },
    };
  } catch (err) {
    if (err instanceof AppError) return toolError(err.message);
    console.error(err);
    return toolError("Internal error while running the tool");
  }
}

async function handle(ctx: Ctx, actor: Actor, msg: Request) {
  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion;
      const protocolVersion =
        typeof requested === "string" && SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "project-documents-library", title: "Project Documents Library", version: "0.1.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: tools.map(describeTool) });
    case "tools/call": {
      const out = await callTool(ctx, actor, msg.params);
      return "error" in out ? rpcError(msg.id, out.error!.code, out.error!.message) : rpcResult(msg.id, out.result);
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

export function mcpRoutes(ctx: Ctx) {
  const app = new Hono();
  const appOrigin = new URL(ctx.config.baseUrl).origin;
  // RFC 9728: the challenge tells OAuth clients where to start signing in.
  const resourceMetadata = `${ctx.config.baseUrl}/.well-known/oauth-protected-resource/mcp`;
  const challenge = (invalid: boolean) => ({
    "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadata}"${invalid ? ', error="invalid_token"' : ""}`,
  });

  app.use(
    bodyLimit({
      maxSize: Math.ceil(ctx.config.maxDocumentBytes * 1.4) + 64 * 1024,
      onError: () => httpError(413, "Request body is too large"),
    }),
  );

  app.post("/", async (c) => {
    // Browsers send Origin; reject other sites to block DNS-rebinding attacks.
    const origin = c.req.header("origin");
    if (origin && origin !== appOrigin) return httpError(403, "Origin not allowed");

    const auth = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    // API tokens (pdl_) for scripts and Claude Code; OAuth access tokens (cao_) for connectors.
    const actor = auth ? (authenticateToken(ctx, auth[1]!) ?? authenticateAccessToken(ctx, auth[1]!)) : null;
    if (!actor) {
      return httpError(401, "Sign in with OAuth, or send an API token (Authorization: Bearer pdl_...)", challenge(Boolean(auth)));
    }

    const accept = c.req.header("accept") ?? "";
    if (accept && !/application\/json|\*\/\*/.test(accept)) return httpError(406, "Client must accept application/json");
    if (!(c.req.header("content-type") ?? "").includes("application/json")) {
      return httpError(415, "Content-Type must be application/json");
    }
    const version = c.req.header("mcp-protocol-version");
    if (version && !SUPPORTED_VERSIONS.includes(version)) {
      return httpError(400, `Unsupported protocol version ${version}; supported: ${SUPPORTED_VERSIONS.join(", ")}`);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(rpcError(null, -32700, "Parse error: invalid JSON"), 400);
    }
    const batch = Array.isArray(body);
    const messages: unknown[] = Array.isArray(body) ? body : [body];
    if (messages.length === 0 || messages.length > MAX_BATCH) {
      return c.json(rpcError(null, -32600, `Send between 1 and ${MAX_BATCH} messages`), 400);
    }
    if (!messages.every((m) => isRequest(m) || isNotificationOrResponse(m))) {
      return c.json(rpcError(null, -32600, "Invalid JSON-RPC message"), 400);
    }

    const requests = messages.filter(isRequest);
    if (requests.length === 0) return c.body(null, 202); // only notifications or responses
    const responses = [];
    for (const r of requests) responses.push(await handle(ctx, actor, r));
    return c.json(batch ? responses : responses[0]);
  });

  const notAllowed = () => httpError(405, "This server is stateless: use POST", { Allow: "POST" });
  app.get("/", notAllowed);
  app.delete("/", notAllowed);
  return app;
}
