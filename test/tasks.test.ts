import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addUser, makeApp, setupAdmin, type Client } from "./helpers.js";

/** A local model that finds the same three tasks every time, one of them written as a spreadsheet formula. */
let server: http.Server;
let env: ReturnType<typeof makeApp>;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const tasks = [
      { title: "Order bulbs", notes: null, assignee: "Mira", due: "2026-03-31" },
      { title: "Dig the pond", assignee: "Team", due: "next spring" },
      { title: '=HYPERLINK("http://evil.example","x")', notes: "" },
    ];
    req.resume().on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ tasks }) } }] })));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  env = makeApp({ llm: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, model: "local-model", visionModel: "local-model" } });
});
afterAll(async () => {
  env.cleanup();
  await new Promise<void>((r) => server.close(() => r()));
});

async function generate(client: Client) {
  expect((await client.post("/api/projects/garden/documents/plan/tasks/generate", { engine: "local" })).status).toBe(202);
  for (let i = 0; i < 100; i++) {
    const { body } = await client.get("/api/projects/garden/tasks?document=plan");
    if (!body.running) return body.tasks as { id: string; title: string; status: string; dueDate: string | null }[];
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("tasks never finished");
}

it("finding tasks again keeps people's changes; only editors change them, through their own project; CSV cells can't be formulas", async () => {
  const { client: admin } = await setupAdmin(env.app);
  const { client: member } = await addUser(env.app, admin, "member@example.com");
  await admin.post("/api/projects", { name: "Garden", visibility: "workspace" }); // member can only view
  await admin.post("/api/projects/garden/documents", { slug: "plan", content: "Beds, bulbs (Mira) and a pond", filename: "plan.txt" });
  await member.post("/api/projects", { name: "Mine" });

  const [bulbs, pond] = await generate(admin);
  expect(bulbs).toMatchObject({ title: "Order bulbs", assignee: "Mira", dueDate: "2026-03-31" });
  expect(pond).toMatchObject({ dueDate: null, assignee: "" }); // not a date, and nobody the document names

  await admin.patch(`/api/projects/garden/tasks/${bulbs!.id}`, { status: "done", notes: "From the co-op" });
  const again = await generate(admin);
  expect(again).toHaveLength(3);
  expect(again[0]).toMatchObject({ id: bulbs!.id, status: "done", notes: "From the co-op" });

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

  // Private to the project: people outside it get nothing.
  await admin.patch("/api/projects/garden", { visibility: "private" });
  expect((await member.get("/api/projects/garden/tasks")).status).toBe(404);
  expect((await member.get("/api/projects/garden/tasks/export")).status).toBe(404);
});
