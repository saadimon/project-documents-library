import { Hono } from "hono";
import { z } from "zod";
import type { Ctx } from "../../services/context.js";
import * as tasks from "../../services/tasks.js";
import { actorOf, type Env } from "../env.js";
import { body, query } from "../validate.js";

const fields = {
  title: z.string().max(tasks.MAX_TITLE_CHARS),
  notes: z.string().max(tasks.MAX_NOTES_CHARS).optional(),
  assignee: z.string().max(tasks.MAX_ASSIGNEE_CHARS).optional(),
  dueDate: z.string().max(10).nullable().optional(),
};
const filters = z.object({
  document: z.string().max(100).optional(),
  status: z.enum(["open", ...tasks.TASK_STATUSES]).optional(),
});

/** Under /api/projects: a project's tasks, and the ones found in or added to a document. */
export function taskRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  app.get("/:project/tasks", (c) => c.json(tasks.listTasks(ctx, actorOf(c), c.req.param("project"), query(c, filters))));

  app.get("/:project/tasks/export", (c) => {
    const q = query(c, filters.extend({ format: z.enum(["csv", "md"]).default("csv") }));
    const file = tasks.exportTasks(ctx, actorOf(c), c.req.param("project"), q);
    return c.body(file.body, 200, {
      "Content-Type": `${file.mime}; charset=utf-8`,
      "Content-Disposition": `attachment; filename="${file.filename}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
  });

  app.patch("/:project/tasks/:id", async (c) => {
    const patch = await body(c, z.object({ ...fields, title: fields.title.optional(), status: z.enum(tasks.TASK_STATUSES).optional(), deferredReason: z.string().max(tasks.MAX_REASON_CHARS).optional(), before: z.string().max(100).nullable().optional() }));
    return c.json({ task: tasks.updateTask(ctx, actorOf(c), c.req.param("project"), c.req.param("id"), patch) });
  });

  /** Strict, so a filter this doesn't know (say, status) is refused instead of deleting more than was meant. */
  app.delete("/:project/tasks", (c) => {
    const { document } = query(c, z.strictObject({ document: z.string().min(1).max(100).optional() }));
    return c.json({ deleted: tasks.deleteAllTasks(ctx, actorOf(c), c.req.param("project"), document) });
  });

  app.delete("/:project/tasks/:id", (c) => {
    tasks.deleteTask(ctx, actorOf(c), c.req.param("project"), c.req.param("id"));
    return c.body(null, 204);
  });

  app.post("/:project/documents/:document/tasks", async (c) => {
    const input = await body(c, z.object(fields));
    return c.json({ task: tasks.addTask(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), input) }, 201);
  });

  /** Finds tasks in the document in the background; GET …/tasks?document= shows them as they come. */
  app.post("/:project/documents/:document/tasks/generate", async (c) => {
    const { engine, model } = await body(c, z.object({ engine: z.string().min(1).max(40), model: z.string().trim().min(1).max(100).optional() }));
    await tasks.generateTasks(ctx, actorOf(c), c.req.param("project"), c.req.param("document"), engine, model);
    return c.json({ started: true }, 202);
  });

  return app;
}
