/**
 * Task reminders by email. A person is reminded once about each task given to them, the day
 * before it is due (or as soon as it is seen, if that is later), in one message for all of
 * them. A task is given to a person when its assignee is their name, exactly; tasks name
 * people as the documents do, so anything else has nobody to write to.
 *
 * Only people who asked for a project's email are written to about its tasks, and only while
 * they can open the task's document.
 */
import { all, run } from "../db/query.js";
import { startWorker } from "../lib/background.js";
import type { Ctx } from "./context.js";
import { mailEnabled, sendMail, signature } from "./mail.js";
import { CAN_OPEN } from "./notifications.js";

/** Overdue tasks older than this are left alone: nobody wants last year's list on the first day. */
const OVERDUE_DAYS = 7;
/** Reminders go out in the server's daytime. */
const FROM_HOUR = 7;
const CHECK_EVERY_MS = 15 * 60_000;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toLocaleDateString("en-CA");

interface Due {
  id: string;
  title: string;
  due_date: string;
  project: string;
  slug: string;
  document_title: string;
  user_id: string;
  email: string;
}

/** Sends the reminders that are due now. Returns how many people were written to. */
export async function sendReminders(ctx: Ctx): Promise<number> {
  if (!mailEnabled(ctx)) return 0;
  const today = day(0);
  const tomorrow = day(1);
  const rows = all<Due>(
    ctx.db,
    `SELECT t.id, t.title, t.due_date, p.slug AS project, d.slug, d.title AS document_title, u.id AS user_id, u.email
     FROM tasks t JOIN documents d ON d.id = t.document_id JOIN projects p ON p.id = d.project_id
     JOIN users u ON lower(u.name) = lower(trim(t.assignee))
     WHERE t.status IN ('todo', 'doing') AND t.due_date BETWEEN ? AND ? AND t.reminded_for IS NOT t.due_date
       AND d.deleted_at IS NULL AND p.archived_at IS NULL AND ${CAN_OPEN}
       AND EXISTS (SELECT 1 FROM project_emails e WHERE e.user_id = u.id AND e.project_id = p.id)
     ORDER BY t.due_date, t.title`,
    day(-OVERDUE_DAYS),
    tomorrow,
  );
  const people = new Map<string, Due[]>();
  for (const r of rows) people.set(r.user_id, [...(people.get(r.user_id) ?? []), r]);
  for (const tasks of people.values()) {
    const when = (t: Due) => (t.due_date < today ? `was due ${t.due_date}` : t.due_date === today ? "due today" : "due tomorrow");
    const lines = tasks.map((t) => `- ${t.title} (${when(t)})\n  ${t.document_title}: ${ctx.config.baseUrl}/p/${t.project}/d/${t.slug}?tab=tasks`);
    await sendMail(ctx, {
      to: tasks[0]!.email,
      subject: tasks.length === 1 ? `Task ${when(tasks[0]!)}: ${tasks[0]!.title}` : `${tasks.length} tasks are due`,
      text: `These tasks are in your name:\n\n${lines.join("\n\n")}\n\nYou get this because email is on for the project. Turn it off with the Email button on the project's page.${signature(ctx)}`,
    });
    // Marked once the message has gone, so a mail server that is down only delays a reminder.
    for (const t of tasks) run(ctx.db, "UPDATE tasks SET reminded_for = ? WHERE id = ?", t.due_date, t.id);
  }
  return people.size;
}

export function startReminders(ctx: Ctx): () => void {
  if (!mailEnabled(ctx)) return () => {};
  const worker = startWorker(
    "Task reminders",
    async () => {
      if (new Date().getHours() >= FROM_HOUR) await sendReminders(ctx);
      return false;
    },
    CHECK_EVERY_MS,
  );
  return () => worker.stop();
}
