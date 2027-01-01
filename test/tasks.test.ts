import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { failInterruptedActivity } from "../src/services/activity.js";
import { addUser, makeApp, setupAdmin, type Client } from "./helpers.js";

/**
 * A local model that finds the same three tasks every time, one of them written as a spreadsheet
 * formula, and takes its time over a document about a greenhouse.
 */
/** Every request the model got, to check what it was told. */
const prompts: string[] = [];
let server: http.Server;
let env: ReturnType<typeof makeApp>;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const tasks = [
      { title: "Order bulbs", notes: null, assignee: "Mira", status: "In progress", due: "2026-03-31" },
      { title: "Dig the pond", assignee: "Team", due: "next spring" },
      { title: '=HYPERLINK("http://evil.example","x")', notes: "", assignee: "admin" },
    ];
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      prompts.push(body);
      const reply = () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ tasks }) } }] }));
      if (body.includes("Greenhouse")) setTimeout(reply, 300);
      else reply();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  env = makeApp({ llm: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, model: "local-model", visionModel: "local-model" } });
});
afterAll(async () => {
  env.cleanup();
  await new Promise<void>((r) => server.close(() => r()));
});

async function generate(client: Client, slug = "plan", start = true) {
  if (start) expect((await client.post(`/api/projects/garden/documents/${slug}/tasks/generate`, { engine: "local" })).status).toBe(202);
  for (let i = 0; i < 100; i++) {
    const { body } = await client.get(`/api/projects/garden/tasks?document=${slug}`);
    if (!body.running) return body.tasks as { id: string; title: string; status: string; dueDate: string | null }[];
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("tasks never finished");
}

it("finding tasks again keeps people's changes; only editors change them, through their own project; CSV cells can't be formulas", async () => {
  const { client: admin } = await setupAdmin(env.app);
  const { client: member } = await addUser(env.app, admin, "member@example.com");
  await admin.post("/api/projects", { name: "Garden", visibility: "workspace" }); // member can only view
  await admin.post("/api/projects/garden/documents", { slug: "plan", content: "Beds, bulbs by 31 March (Mira has started) and a pond", filename: "plan.txt" });
  await member.post("/api/projects", { name: "Mine" });

  const [bulbs, pond, formula] = await generate(admin);
  expect(bulbs).toMatchObject({ title: "Order bulbs", assignee: "Mira", status: "doing", dueDate: "2026-03-31" });
  expect(pond).toMatchObject({ dueDate: null, assignee: "", status: "todo" }); // not a date, and nobody the document names
  // Being one of the project's people isn't enough: the document has to point to them.
  expect(formula).toMatchObject({ assignee: "" });

  await admin.patch(`/api/projects/garden/tasks/${bulbs!.id}`, { status: "done", notes: "From the co-op" });
  // The project's brief is written from published documents only, by editors, and then goes with the next file's tasks.
  await admin.post("/api/projects/garden/documents", { slug: "koi", title: "Koi purchase", content: "Twelve koi, in secret", filename: "koi.txt", draft: true });
  expect((await member.put("/api/projects/garden/brief", { text: "Mine now" })).status).toBe(403);
  expect((await member.post("/api/projects/garden/brief/generate", { engine: "local" })).status).toBe(403);
  expect((await admin.post("/api/projects/garden/brief/generate", { engine: "local" })).status).toBe(202);
  for (let i = 0; i < 100 && (await admin.get("/api/projects/garden/brief")).body.running; i++) await new Promise((r) => setTimeout(r, 20));
  expect((await member.get("/api/projects/garden/brief")).body.brief.text).toContain("Order bulbs");
  expect(prompts.at(-1)).toContain("<documents>");
  expect(prompts.at(-1)).not.toContain("Koi");

  const again = await generate(admin);
  expect(prompts.at(-1)).toContain("<project>");

  // A question is answered only from what the asker can read: not another person's draft, nor a project they aren't in.
  await admin.post("/api/projects", { name: "Vault" });
  await admin.post("/api/projects/vault/documents", { slug: "fish", content: "The koi budget is 900 pounds", filename: "fish.txt" });
  const ask = async (client: Client, input: object) => {
    const started = await client.post("/api/ask", { question: "What is planned for the koi and the bulbs?", engine: "local", ...input });
    if (started.status !== 202) return started;
    for (let i = 0; i < 100; i++) {
      const turn = await client.get(`/api/ask/turns/${started.body.turn.id}`);
      if (turn.body.state !== "running") return { ...turn, conversation: started.body.conversation as string };
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("the question was never answered");
  };
  const refs = (turn: any) => turn.sources.map((s: any) => s.ref).sort();
  const asked = (await ask(member, {})) as any;
  expect(refs(asked.body)).toEqual(["garden/plan"]);
  expect(prompts.at(-1)).toContain("bulbs by 31 March");
  // The tasks of what was found go along, as the asker may see them.
  expect(prompts.at(-1)).toContain("[done] Order bulbs");
  expect(prompts.at(-1)).toContain("From the co-op");
  expect(prompts.at(-1)).not.toMatch(/koi budget|Twelve koi/);
  expect((await ask(member, { project: "vault" })).status).toBe(404);
  expect((await ask(member, { project: "garden", document: "koi" })).status).toBe(404);
  const wide = (await ask(admin, {})) as any;
  expect(refs(wide.body)).toEqual(["garden/koi", "garden/plan", "vault/fish"]);
  // A saved conversation is its asker's alone, and an answer is withheld once one of its documents can't be read.
  expect((await member.get("/api/ask/conversations")).body.conversations.map((c: any) => c.id)).toEqual([asked.conversation]);
  for (const path of [`conversations/${wide.conversation}`, `turns/${wide.body.id}`]) expect((await member.get(`/api/ask/${path}`)).status).toBe(404);
  expect((await member.post("/api/ask", { question: "And the koi?", engine: "local", conversation: wide.conversation })).status).toBe(404);
  expect((await member.post(`/api/ask/turns/${wide.body.id}/stop`)).status).toBe(404);
  expect((await member.delete(`/api/ask/conversations/${wide.conversation}`)).status).toBe(404);
  await admin.patch("/api/projects/garden", { visibility: "private" });
  expect((await member.get(`/api/ask/conversations/${asked.conversation}`)).body.turns[0]).toMatchObject({ withheld: true, answer: "", sources: [] });
  await admin.patch("/api/projects/garden", { visibility: "workspace" });
  expect((await member.get(`/api/ask/conversations/${asked.conversation}`)).body.turns[0].answer).not.toBe("");
  expect(again).toHaveLength(3);
  expect(again[0]).toMatchObject({ id: bulbs!.id, status: "done", notes: "From the co-op" });

  // Deferred tasks aren't open, the report counts every status whatever is asked for, and taking one up drops its reason.
  await admin.patch(`/api/projects/garden/tasks/${formula!.id}`, { status: "deferred", deferredReason: "Not ours" });
  const report = (await admin.get("/api/projects/garden/tasks?status=open")).body;
  expect(report.tasks).toHaveLength(1);
  expect(report.progress).toEqual({ todo: 1, doing: 0, done: 1, deferred: 1, total: 3 });
  expect((await admin.patch(`/api/projects/garden/tasks/${formula!.id}`, { status: "todo" })).body.task).toMatchObject({ status: "todo", deferredReason: "" });

  // Placing a task on the board puts it above the one named, and the column keeps that order.
  await admin.patch(`/api/projects/garden/tasks/${formula!.id}`, { before: pond!.id });
  const ranked = (await admin.get("/api/projects/garden/tasks?status=todo")).body.tasks.sort((a: any, b: any) => a.rank - b.rank);
  expect(ranked.map((t: any) => t.id)).toEqual([formula!.id, pond!.id]);

  // Viewers read; they can't change tasks, nor reach them through a project they own.
  expect((await member.get("/api/projects/garden/tasks?status=open")).body.tasks).toHaveLength(2);
  expect((await member.post("/api/projects/garden/documents/plan/tasks/generate", { engine: "local" })).status).toBe(403);
  expect((await member.patch(`/api/projects/garden/tasks/${pond!.id}`, { status: "done" })).status).toBe(403);
  expect((await member.patch(`/api/projects/mine/tasks/${pond!.id}`, { status: "done" })).status).toBe(404);
  expect((await member.delete(`/api/projects/mine/tasks/${pond!.id}`)).status).toBe(404);

  const csv = (await member.get("/api/projects/garden/tasks/export?format=csv")).text;
  expect(csv).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`);

  // Deleting all stays within the document asked for, and never ignores a filter it doesn't support.
  await admin.post("/api/projects/garden/documents", { slug: "shed", content: "Paint it", filename: "shed.txt" });
  await admin.post("/api/projects/garden/documents/shed/tasks", { title: "Paint the shed" });
  expect((await member.delete("/api/projects/garden/tasks")).status).toBe(403);
  expect((await admin.delete("/api/projects/garden/tasks?status=done")).status).toBe(400);
  expect((await admin.delete("/api/projects/garden/tasks?document=plan")).body).toEqual({ deleted: 3 });
  expect((await admin.get("/api/projects/garden/tasks")).body.tasks).toMatchObject([{ title: "Paint the shed" }]);
  expect((await admin.delete("/api/projects/garden/tasks")).body).toEqual({ deleted: 1 });

  // A run can be stopped by whoever started it, and nobody else; nothing more is added after that.
  const running = async () => (await admin.get("/api/activity")).body.activity.find((a: any) => a.state === "running");
  await admin.post("/api/projects/garden/documents", { slug: "greenhouse", content: "Greenhouse: glaze it", filename: "greenhouse.txt" });
  expect((await admin.post("/api/projects/garden/documents/greenhouse/tasks/generate", { engine: "local" })).status).toBe(202);
  const job = await running();
  expect((await member.post(`/api/activity/${job.id}/stop`)).status).toBe(404);
  expect((await admin.post(`/api/activity/${job.id}/stop`)).status).toBe(204);
  expect(await generate(admin, "greenhouse", false)).toEqual([]);
  expect((await admin.get("/api/activity")).body.activity[0]).toMatchObject({ id: job.id, state: "stopped" });

  // A job the server was restarted under is reported as failed, not left running for ever.
  expect((await admin.post("/api/projects/garden/documents/greenhouse/tasks/generate", { engine: "local" })).status).toBe(202);
  failInterruptedActivity(env.ctx);
  expect((await admin.get("/api/activity")).body.activity[0]).toMatchObject({ state: "failed", message: expect.stringContaining("restarted") });
  await generate(admin, "greenhouse", false); // let it end before the next step
  expect((await admin.get("/api/activity")).body.activity[0]).toMatchObject({ state: "failed" });
  await admin.delete("/api/projects/garden/tasks?document=greenhouse");

  // Private to the project: people outside it get nothing.
  await admin.patch("/api/projects/garden", { visibility: "private" });
  expect((await member.get("/api/projects/garden/tasks")).status).toBe(404);
  expect((await member.get("/api/projects/garden/tasks/export")).status).toBe(404);
});
