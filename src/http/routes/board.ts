import { Hono } from "hono";
import { z } from "zod";
import * as board from "../../services/board.js";
import type { Ctx } from "../../services/context.js";
import { actorOf, type Env } from "../env.js";
import { body } from "../validate.js";

const token = z.string().trim().max(500).optional();
const column = z.string().min(1).max(100);

/** Under /api/projects: a project's connection to the task board, and sending tasks to it. */
export function boardRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  app.get("/:project/board", (c) => c.json(board.boardSettings(ctx, actorOf(c), c.req.param("project"))));

  /** POST, since it carries a token: the board projects it can see. */
  app.post("/:project/board/choices", async (c) => {
    const input = await body(c, z.object({ token }));
    return c.json({ projects: await board.boardChoices(ctx, actorOf(c), c.req.param("project"), input.token) });
  });

  app.put("/:project/board", async (c) => {
    const input = await body(
      c,
      z.object({ token, project: z.string().min(1).max(50), board: z.string().min(1).max(100), columns: z.object({ todo: column, doing: column, done: column, deferred: z.string().max(100).default("") }) }),
    );
    return c.json(await board.connectBoard(ctx, actorOf(c), c.req.param("project"), input));
  });

  app.delete("/:project/board", (c) => {
    board.disconnectBoard(ctx, actorOf(c), c.req.param("project"));
    return c.body(null, 204);
  });

  app.post("/:project/board/sync", async (c) => c.json(await board.syncBoardNow(ctx, actorOf(c), c.req.param("project"))));

  app.post("/:project/board/tasks", async (c) => {
    const { tasks } = await body(c, z.object({ tasks: z.array(z.string().min(1).max(100)).min(1).max(200) }));
    return c.json(await board.sendToBoard(ctx, actorOf(c), c.req.param("project"), tasks));
  });

  return app;
}
