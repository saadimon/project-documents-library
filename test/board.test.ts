import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addUser, makeApp, setupAdmin } from "./helpers.js";

/** A task board speaking MCP: one project, three mapped columns and one that stands for no status. */
interface Ticket {
  key: string;
  title: string;
  column: string;
  assignee: string | null;
  due: string | null;
  description: string;
  url: string;
  comments?: string[];
}
const tickets: Ticket[] = [];
const calls: string[] = [];
let server: http.Server;
let env: ReturnType<typeof makeApp>;

function tool(name: string, a: Record<string, string>): unknown {
  calls.push(name);
  const find = () => tickets.find((t) => t.key === a.ticket)!;
  if (name === "list_projects") return [{ key: "BRD", name: "Board", boards: [{ name: "Main", columns: ["Triage", "To do", "In progress", "Done", "Deferred"] }], members: ["Mira Khan"] }];
  if (name === "list_tickets") return { tickets };
  if (name === "create_ticket") {
    const key = `BRD-${tickets.length + 1}`;
    tickets.push({ key, title: a.title!, column: a.column!, assignee: a.assignee ?? null, due: a.due ?? null, description: a.description!, url: `https://board.example/${key}` });
    return tickets.at(-1);
  }
  if (name === "update_ticket") {
    const t = find();
    if (a.title) t.title = a.title;
    if (a.assignee) t.assignee = a.assignee === "none" ? null : a.assignee;
    if (a.due) t.due = a.due === "none" ? null : a.due;
    return t;
  }
  if (name === "add_comment") return void (find().comments ??= []).push(a.text!) ?? {};
  if (name === "move_ticket") return Object.assign(find(), { column: a.column });
  throw new Error(name);
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      if (req.headers.authorization !== "Bearer board-token") return void res.writeHead(401).end("{}");
      const m = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      const result = m.method === "tools/call" ? { content: [{ type: "text", text: JSON.stringify(tool(m.params.name, m.params.arguments)) }] } : {};
      res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  env = makeApp({ boardUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
});
afterAll(async () => {
  env.cleanup();
  await new Promise<void>((r) => server.close(() => r()));
});

it("only chosen tasks go to the board, by people allowed to; connected tasks then follow their tickets both ways", async () => {
  const { client: admin } = await setupAdmin(env.app);
  const { client: member } = await addUser(env.app, admin, "member@example.com");
  await admin.post("/api/projects", { name: "Garden", visibility: "workspace" }); // member can only view
  await member.post("/api/projects", { name: "Mine" });
  await admin.post("/api/projects/garden/documents", { slug: "plan", content: "Beds and bulbs", filename: "plan.txt" });
  const add = async (title: string, extra = {}) => (await admin.post("/api/projects/garden/documents/plan/tasks", { title, ...extra })).body.task.id as string;
  const bulbs = await add("Order bulbs", { assignee: "mira khan", dueDate: "2026-03-31" });
  const pond = await add("Dig the pond");

  // A token the board refuses connects nothing; the saved one is never sent back.
  const link = { project: "BRD", board: "Main", columns: { todo: "To do", doing: "In progress", done: "Done", deferred: "Deferred" } };
  expect((await admin.put("/api/projects/garden/board", { ...link, token: "wrong" })).status).toBe(400);
  expect((await admin.put("/api/projects/garden/board", { ...link, token: "board-token", columns: { ...link.columns, doing: "To do" } })).status).toBe(400);
  expect((await member.put("/api/projects/garden/board", { ...link, token: "board-token" })).status).toBe(403);
  const connected = await admin.put("/api/projects/garden/board", { ...link, token: "board-token" });
  expect(connected.status).toBe(200);
  expect(connected.text).not.toContain("board-token");

  // Connecting sends nothing. Viewers can't send, and nobody sends another project's tasks.
  await admin.post("/api/projects/garden/board/sync");
  expect(tickets).toHaveLength(0);
  expect((await member.post("/api/projects/garden/board/tasks", { tasks: [bulbs] })).status).toBe(403);
  await member.put("/api/projects/mine/board", { ...link, token: "board-token" });
  expect((await member.post("/api/projects/mine/board/tasks", { tasks: [bulbs] })).body).toEqual({ sent: 0, matched: 0, alreadyConnected: 0 });
  expect(tickets).toHaveLength(0);

  // Sending one task makes one ticket, once, assigned to the board member the name matches.
  expect((await admin.post("/api/projects/garden/board/tasks", { tasks: [bulbs] })).body).toEqual({ sent: 1, matched: 0, alreadyConnected: 0 });
  expect((await admin.post("/api/projects/garden/board/tasks", { tasks: [bulbs] })).body).toEqual({ sent: 0, matched: 0, alreadyConnected: 1 });
  expect(tickets).toMatchObject([{ key: "BRD-1", title: "Order bulbs", column: "To do", assignee: "Mira Khan", due: "2026-03-31" }]);
  const list = async () => (await admin.get("/api/projects/garden/tasks")).body.tasks as { id: string; title: string; status: string; ticket: unknown }[];
  expect((await list()).find((t) => t.id === pond)!.ticket).toBeNull();
  expect((await list()).find((t) => t.id === bulbs)!.ticket).toEqual({ key: "BRD-1", url: "https://board.example/BRD-1" });

  // The board's changes come here; a column that stands for no status leaves the status alone.
  Object.assign(tickets[0]!, { title: "Order tulip bulbs", column: "Done", assignee: null });
  await admin.post("/api/projects/garden/board/sync");
  expect((await list()).find((t) => t.id === bulbs)).toMatchObject({ title: "Order tulip bulbs", status: "done", assignee: "" });
  tickets[0]!.column = "Triage";
  await admin.post("/api/projects/garden/board/sync");
  expect((await list()).find((t) => t.id === bulbs)).toMatchObject({ status: "done" });

  // Changes here go to the board, and only what changed is sent.
  calls.length = 0;
  await admin.patch(`/api/projects/garden/tasks/${bulbs}`, { status: "doing", dueDate: null });
  await admin.post("/api/projects/garden/board/sync");
  expect(tickets[0]).toMatchObject({ title: "Order tulip bulbs", column: "In progress", due: null });
  await admin.post("/api/projects/garden/board/sync");
  expect(calls.filter((c) => c === "update_ticket" || c === "move_ticket")).toEqual(["update_ticket", "move_ticket"]);

  // A task the board already has a ticket for is connected to it, not sent again, and takes its state.
  tickets.push({ key: "BRD-2", title: "dig the  pond", column: "Done", assignee: null, due: null, description: "by hand", url: "https://board.example/BRD-2" });
  expect((await admin.post("/api/projects/garden/board/tasks", { tasks: [pond] })).body).toEqual({ sent: 1, matched: 1, alreadyConnected: 0 });
  expect(tickets).toHaveLength(2);
  await admin.post("/api/projects/garden/board/sync");
  expect((await list()).find((t) => t.id === pond)).toMatchObject({ status: "done", ticket: { key: "BRD-2" } });

  // Deferring here moves the ticket and says why on it, once; taking it up on the board drops the reason here.
  await admin.patch(`/api/projects/garden/tasks/${pond}`, { status: "deferred", deferredReason: "Ground is frozen" });
  await admin.post("/api/projects/garden/board/sync");
  await admin.post("/api/projects/garden/board/sync");
  expect(tickets[1]).toMatchObject({ column: "Deferred", comments: ["Deferred: Ground is frozen"] });
  tickets[1]!.column = "To do";
  await admin.post("/api/projects/garden/board/sync");
  expect((await list()).find((t) => t.id === pond)).toMatchObject({ status: "todo", deferredReason: "" });
});
