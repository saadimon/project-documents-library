import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addUser, makeApp, setupAdmin } from "./helpers.js";

/** A hosted provider speaking the OpenAI API: it knows one key and two models, and finds one task. */
const seen: { auth: string | undefined; body: Record<string, unknown> }[] = [];
let server: http.Server;
let env: ReturnType<typeof makeApp>;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      if (req.headers.authorization !== "Bearer sk-good") return void res.writeHead(401).end("{}");
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "deep-chat" }, { id: "deep-think" }] }));
      seen.push({ auth: req.headers.authorization, body: JSON.parse(body) });
      const content = `<think>hm</think>\n\`\`\`json\n${JSON.stringify({ tasks: [{ title: "Order bulbs" }] })}\n\`\`\``;
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  env = makeApp({ providers: [{ id: "deep", name: "Deep", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }] });
});
afterAll(async () => {
  env.cleanup();
  await new Promise<void>((r) => server.close(() => r()));
});

it("a provider key is checked, kept secret and runs only its owner's requests, on the model they chose", async () => {
  const { client: admin } = await setupAdmin(env.app);
  const { client: member, user } = await addUser(env.app, admin, "member@example.com");
  await admin.post("/api/projects", { name: "Garden", visibility: "workspace" });
  await admin.put(`/api/projects/garden/members/${user.id}`, { role: "editor" });
  await admin.post("/api/projects/garden/documents", { slug: "plan", content: "Beds and bulbs by spring", filename: "plan.txt" });

  // Only providers on the server's list, keys the provider accepts, and models that key can use.
  expect((await admin.put("/api/auth/me/providers/elsewhere", { apiKey: "sk-good", model: "deep-chat" })).status).toBe(404);
  expect((await admin.put("/api/auth/me/providers/deep", { apiKey: "sk-bad", model: "deep-chat" })).status).toBe(400);
  expect((await admin.put("/api/auth/me/providers/deep", { apiKey: "sk-good", model: "other" })).status).toBe(400);
  expect((await admin.post("/api/auth/me/providers/deep/models", { apiKey: "sk-good" })).body.models).toEqual(["deep-chat", "deep-think"]);
  expect((await admin.put("/api/auth/me/providers/deep", { apiKey: "sk-good", model: "deep-think" })).status).toBe(200);

  const me = await admin.get("/api/auth/me");
  expect(me.text).not.toContain("sk-good");
  expect(me.body.providers).toMatchObject([{ id: "deep", key: { hint: "good", model: "deep-think", usable: true } }]);
  expect(me.body.engines.others).toEqual([{ id: "deep", name: "Deep", model: "deep-think" }]);

  // Someone else's key is never used for another person's request.
  expect((await member.get("/api/auth/me")).body.engines.others).toEqual([]);
  expect((await member.post("/api/projects/garden/documents/plan/tasks/generate", { engine: "deep" })).status).toBe(400);
  expect(seen).toHaveLength(0);

  expect((await admin.post("/api/projects/garden/documents/plan/tasks/generate", { engine: "deep" })).status).toBe(202);
  let tasks: { title: string; model: string }[] = [];
  for (let i = 0; i < 100; i++) {
    const { body } = await admin.get("/api/projects/garden/tasks?document=plan");
    tasks = body.tasks;
    if (!body.running) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(tasks).toMatchObject([{ title: "Order bulbs", model: "deep-think" }]);
  expect(seen[0]).toMatchObject({ auth: "Bearer sk-good", body: { model: "deep-think" } });

  await admin.delete("/api/auth/me/providers/deep");
  expect((await admin.post("/api/projects/garden/documents/plan/tasks/generate", { engine: "deep" })).status).toBe(400);
});
