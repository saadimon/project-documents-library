import { Readable } from "node:stream";
import { Hono } from "hono";
import { z } from "zod";
import { listAudit } from "../../services/audit.js";
import type { Ctx } from "../../services/context.js";
import * as maintenance from "../../services/maintenance.js";
import * as users from "../../services/users.js";
import { actorOf, type Env } from "../env.js";
import { body, query } from "../validate.js";

const role = z.enum(["admin", "member"]);

/** Workspace user management. Every route here except the directory needs an admin. */
export function adminRoutes(ctx: Ctx) {
  const app = new Hono<Env>();

  /** Names and emails of active users, so project owners can add members. */
  app.get("/directory", (c) => {
    actorOf(c);
    return c.json({ users: users.userDirectory(ctx) });
  });

  app.get("/users", (c) => c.json({ users: users.listUsers(ctx, actorOf(c)) }));

  app.patch("/users/:id", async (c) => {
    const patch = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(100).optional(),
        role: role.optional(),
        disabled: z.boolean().optional(),
      }),
    );
    return c.json({ user: users.updateUser(ctx, actorOf(c), c.req.param("id"), patch) });
  });

  app.get("/invites", (c) => c.json({ invites: users.listInvites(ctx, actorOf(c)) }));

  app.post("/invites", async (c) => {
    const input = await body(c, z.object({ email: z.email().optional(), role: role.default("member") }));
    return c.json(await users.createInvite(ctx, actorOf(c), input), 201);
  });

  app.delete("/invites/:id", (c) => {
    users.revokeInvite(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/audit", (c) => {
    users.requireAdmin(actorOf(c));
    const q = query(
      c,
      z.object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        before: z.coerce.number().int().positive().optional(),
      }),
    );
    return c.json(listAudit(ctx, q));
  });

  app.get("/system", (c) => c.json(maintenance.systemReport(ctx, actorOf(c))));

  app.post("/storage/cleanup", async (c) => {
    const { dryRun } = await body(c, z.object({ dryRun: z.boolean().default(false) }));
    return c.json(maintenance.cleanupStorage(ctx, actorOf(c), { dryRun }));
  });

  /** Streams a .tar.gz; read-only admin tokens may take backups (handy for cron). */
  app.get("/backup", (c) => {
    const { filename, stream } = maintenance.createBackup(ctx, actorOf(c));
    return c.body(Readable.toWeb(stream) as ReadableStream, 200, {
      "content-type": "application/gzip",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    });
  });

  return app;
}
