import { now } from "../db/index.js";
import { all, run } from "../db/query.js";
import type { Actor, Ctx } from "./context.js";

export function audit(
  ctx: Ctx,
  actor: Actor | { user: { id: string } } | null,
  action: string,
  targetType: string,
  targetId: string | null,
  details: Record<string, unknown> = {},
): void {
  run(
    ctx.db,
    `INSERT INTO audit_log (user_id, action, target_type, target_id, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    actor?.user.id ?? null,
    action,
    targetType,
    targetId,
    JSON.stringify(details),
    now(),
  );
}

interface AuditRow {
  id: number;
  user_id: string | null;
  user_email: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  details: string;
  created_at: string;
}

export function listAudit(ctx: Ctx, opts: { limit: number; before?: number }) {
  const rows = all<AuditRow>(
    ctx.db,
    `SELECT l.*, u.email AS user_email FROM audit_log l
     LEFT JOIN users u ON u.id = l.user_id
     WHERE (? IS NULL OR l.id < ?)
     ORDER BY l.id DESC LIMIT ?`,
    opts.before ?? null,
    opts.before ?? null,
    opts.limit,
  );
  return {
    entries: rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      userEmail: r.user_email,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      details: JSON.parse(r.details) as Record<string, unknown>,
      createdAt: r.created_at,
    })),
    nextBefore: rows.length === opts.limit ? rows[rows.length - 1]!.id : null,
  };
}
