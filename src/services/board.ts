import { z } from "zod";
import { now } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import { networkReason, startWorker } from "../lib/background.js";
import { seal, unseal } from "../lib/crypto.js";
import { badRequest } from "../lib/errors.js";
import { audit } from "./audit.js";
import type { Actor, Ctx } from "./context.js";
import { projectChanged } from "./live.js";
import { draftParams, draftVisibleSql, loadProject } from "./projects.js";
import type { TaskStatus } from "./tasks.js";

/**
 * Board sync: tasks mirrored as tickets on the task board at BOARD_URL (a Mozsai Board, spoken
 * to through its MCP endpoint). An owner connects the project to one board with their board
 * token. Tasks are made here only; editors choose which to send to the board. A task that was
 * sent is connected to its ticket, and from then on a change to the title, status, assignee or
 * due date on either side is carried to the other. A board may have a column for deferred
 * tickets; the reason a task was deferred here is posted on its ticket as a comment.
 *
 * Each task keeps the values both sides last agreed on. At a sync, a field the board changed
 * since then is taken from the board; otherwise a field the task changed is sent to it. So when
 * both changed the same field between two syncs, the board's value stays.
 *
 * Not mirrored: notes go to the ticket's description but aren't read back, tickets made on
 * the board don't become tasks (a task needs a document to belong to), and deleting on one
 * side leaves the other alone.
 */

/** How often a connected project asks the board what changed there. */
const POLL_MS = 60_000;
/** The board takes titles under 200 characters. */
const boardTitle = (title: string) => title.slice(0, 199);
const STATUSES = ["todo", "doing", "done", "deferred"] as const;

/** The column each status lives in. "deferred" is "" or missing when the board has no such column. */
type Columns = Record<TaskStatus, string>;

/** A failure the board caused or reported: shown to people as it is, never a server error. */
class BoardError extends Error {}

// ------------------------------------------------------------------------ client

const BoardProject = z.object({
  key: z.string(),
  name: z.string(),
  boards: z.array(z.object({ name: z.string(), columns: z.array(z.string()) })),
  members: z.array(z.string()).default([]),
});
const Ticket = z.object({
  key: z.string(),
  title: z.string(),
  column: z.string(),
  assignee: z.string().nullish(),
  due: z.string().nullish(),
  url: z.string().nullish(),
});

function shaped<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BoardError("The board answered in a way this version doesn't understand");
  return parsed.data;
}

type Call = (tool: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Opens a conversation with the board's MCP endpoint and returns how to call its tools. */
async function openBoard(url: string, token: string): Promise<Call> {
  let session: string | null = null;
  let id = 0;
  const send = async (method: string, params: unknown, reply = true): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        redirect: "error", // the token goes to BOARD_URL and nowhere else
        signal: AbortSignal.timeout(30_000),
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...(reply ? { id: ++id } : {}), method, params }),
      });
    } catch (err) {
      throw new BoardError(`The board couldn't be reached (${networkReason(err)})`);
    }
    if (res.status === 401 || res.status === 403) throw new BoardError("The board didn't accept this token. Create a new one on the board's Account page.");
    const text = await res.text();
    if (!reply) return null;
    session ??= res.headers.get("mcp-session-id");
    // The answer is one JSON message, or a stream of events whose data lines are messages.
    const messages = res.headers.get("content-type")?.includes("text/event-stream")
      ? text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5))
      : [text];
    for (const m of messages) {
      let message: { id?: unknown; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(m);
      } catch {
        continue;
      }
      if (message.id !== id) continue;
      if (message.error) throw new BoardError(`The board refused: ${String(message.error.message ?? "no reason given").slice(0, 300)}`);
      return message.result;
    }
    throw new BoardError(`The board gave no usable answer (HTTP ${res.status})`);
  };
  await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "project-documents-library", version: "1" } });
  await send("notifications/initialized", undefined, false);
  return async (tool, args = {}) => {
    const result = (await send("tools/call", { name: tool, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean } | null;
    const text = result?.content?.find((c) => c.type === "text")?.text ?? "";
    if (result?.isError) throw new BoardError(`The board refused: ${text.slice(0, 300) || tool}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new BoardError("The board answered in a way this version doesn't understand");
    }
  };
}

// ---------------------------------------------------------------------- settings

interface LinkRow {
  project_id: string;
  sealed_token: string;
  board_project: string;
  board: string;
  columns: string;
  synced_at: string | null;
  last_error: string | null;
}

const linkOf = (ctx: Ctx, projectId: string) => one<LinkRow>(ctx.db, "SELECT * FROM board_links WHERE project_id = ?", projectId);

function boardUrl(ctx: Ctx): string {
  if (!ctx.config.boardUrl) throw badRequest("This server has no task board set up (BOARD_URL)");
  return ctx.config.boardUrl;
}

/** Runs a conversation with the board, turning its failures into a 400 that says what it said. */
async function withBoard<T>(ctx: Ctx, token: string, work: (call: Call) => Promise<T>): Promise<T> {
  try {
    return await work(await openBoard(boardUrl(ctx), token));
  } catch (err) {
    throw err instanceof BoardError ? badRequest(err.message) : err;
  }
}

/** Whether this server has a board, and what the project is connected to. Never the token. */
export function boardSettings(ctx: Ctx, actor: Actor, slug: string) {
  const { project } = loadProject(ctx, actor, slug);
  const link = linkOf(ctx, project.id);
  return {
    available: ctx.config.boardUrl !== null,
    link: link && {
      project: link.board_project,
      board: link.board,
      columns: JSON.parse(link.columns) as Columns,
      syncedAt: link.synced_at,
      error: link.last_error,
    },
  };
}

/** The column each status most likely lives in, going by the columns' names. */
function guessColumns(columns: string[]): Columns {
  const find = (re: RegExp) => columns.find((c) => re.test(c));
  const todo = find(/^to.?do$/i) ?? find(/backlog|open/i) ?? columns[0] ?? "";
  return { todo, doing: find(/progress|doing/i) ?? "", done: find(/^(done|complete|closed)/i) ?? "", deferred: find(/defer|on.?hold|later|postpon/i) ?? "" };
}

/** The saved token when none is typed in, so the columns can be changed without it. */
function tokenFor(ctx: Ctx, projectId: string, given: string | undefined): string {
  const link = given?.trim() ? null : linkOf(ctx, projectId);
  const token = given?.trim() || (link ? unseal(ctx.config.secretKey, link.sealed_token) : null);
  if (!token) throw badRequest("Enter a token from the board's Account page");
  return token;
}

/** The board projects a token can see, for choosing what to connect to. */
export async function boardChoices(ctx: Ctx, actor: Actor, slug: string, token?: string) {
  const { project } = loadProject(ctx, actor, slug, "owner");
  const projects = await withBoard(ctx, tokenFor(ctx, project.id, token), async (call) => shaped(z.array(BoardProject), await call("list_projects")));
  return projects.map((p) => ({ key: p.key, name: p.name, boards: p.boards.map((b) => ({ ...b, suggested: guessColumns(b.columns) })) }));
}

/** Connects the project to a board, or changes which. Nothing is sent until someone chooses tasks to send. */
export async function connectBoard(
  ctx: Ctx,
  actor: Actor,
  slug: string,
  input: { token?: string | undefined; project: string; board: string; columns: Columns },
) {
  const { project } = loadProject(ctx, actor, slug, "owner");
  const token = tokenFor(ctx, project.id, input.token);
  const projects = await withBoard(ctx, token, async (call) => shaped(z.array(BoardProject), await call("list_projects")));
  const board = projects.find((p) => p.key === input.project)?.boards.find((b) => b.name === input.board);
  if (!board) throw badRequest(`This token can't see the board "${input.board}" in ${input.project}`);
  const chosen = STATUSES.map((s) => input.columns[s]).filter((c, i) => c || STATUSES[i] !== "deferred"); // deferred may have none
  if (chosen.some((c) => !board.columns.includes(c))) throw badRequest(`Choose columns of the board "${input.board}"`);
  // Two statuses in one column couldn't be told apart when reading the board back.
  if (new Set(chosen).size !== chosen.length) throw badRequest("Choose a different column for each status");
  run(
    ctx.db,
    `INSERT INTO board_links (project_id, sealed_token, board_project, board, columns, connected_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET sealed_token = excluded.sealed_token, board_project = excluded.board_project, board = excluded.board,
       columns = excluded.columns, connected_by = excluded.connected_by, synced_at = NULL, last_error = NULL`,
    project.id,
    seal(ctx.config.secretKey, token),
    input.project,
    input.board,
    JSON.stringify(input.columns),
    actor.user.id,
    now(),
  );
  // Tickets of a board project this one was connected to before aren't these tasks' any more.
  const prefix = `${input.project}-`;
  run(
    ctx.db,
    `UPDATE tasks SET ticket = NULL, ticket_url = NULL, ticket_synced = NULL
     WHERE ticket IS NOT NULL AND substr(ticket, 1, ?) <> ? AND document_id IN (SELECT id FROM documents WHERE project_id = ?)`,
    prefix.length,
    prefix,
    project.id,
  );
  audit(ctx, actor, "project.board_connected", "project", project.id, { board: `${input.project}/${input.board}` });
  boardTouched(project.id);
  projectChanged(ctx, project.id);
  return boardSettings(ctx, actor, slug);
}

/** Stops mirroring. Tickets stay on the board, and tasks remember theirs in case it is connected again. */
export function disconnectBoard(ctx: Ctx, actor: Actor, slug: string): void {
  const { project } = loadProject(ctx, actor, slug, "owner");
  if (run(ctx.db, "DELETE FROM board_links WHERE project_id = ?", project.id).changes) {
    audit(ctx, actor, "project.board_disconnected", "project", project.id);
    projectChanged(ctx, project.id);
  }
}

/** Syncs now and waits for it, for someone who doesn't want to wait for the next round. */
export async function syncBoardNow(ctx: Ctx, actor: Actor, slug: string) {
  const { project } = loadProject(ctx, actor, slug, "editor");
  boardUrl(ctx);
  if (!linkOf(ctx, project.id)) throw badRequest("This project isn't connected to a board");
  await syncProject(ctx, project.id);
  return boardSettings(ctx, actor, slug);
}

// -------------------------------------------------------------------------- sync

/** What a task and its ticket last agreed on. Title, assignee and due are as the board holds them. */
interface Synced {
  title: string;
  status: TaskStatus;
  assignee: string;
  due: string | null;
  notes: string;
  /** The deferral reason last posted on the ticket. */
  reason?: string;
}

interface MirrorRow {
  id: string;
  title: string;
  notes: string;
  assignee: string;
  due_date: string | null;
  status: TaskStatus;
  deferred_reason: string;
  ticket: string | null;
  ticket_synced: string | null;
  slug: string;
  document_title: string;
}

interface Board {
  call: Call;
  link: LinkRow;
  columns: Columns;
  /** The board project's people: a ticket can only be assigned to one of them. */
  members: string[];
  /** Where a ticket's description points back to. */
  tasksUrl: (documentSlug: string) => string;
}

/** Projects with a change to send, picked up by the worker within seconds. */
const dirty = new Set<string>();
const inFlight = new Map<string, Promise<void>>();

/** A task in this project was added or changed: sync soon, if it is connected to a board. */
export function boardTouched(projectId: string): void {
  dirty.add(projectId);
}

/** Brings one project and its board into line. One sync per project at a time; a second caller waits for the first. */
export function syncProject(ctx: Ctx, projectId: string): Promise<void> {
  let sync = inFlight.get(projectId);
  if (!sync) {
    sync = syncOnce(ctx, projectId).finally(() => inFlight.delete(projectId));
    inFlight.set(projectId, sync);
  }
  return sync;
}

async function syncOnce(ctx: Ctx, projectId: string): Promise<void> {
  dirty.delete(projectId);
  const link = linkOf(ctx, projectId);
  if (!link || !ctx.config.boardUrl) return;
  let error: string | null;
  try {
    error = await mirror(ctx, ctx.config.boardUrl, link);
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    error = err.message;
  }
  run(ctx.db, "UPDATE board_links SET synced_at = ?, last_error = ? WHERE project_id = ?", now(), error, projectId);
  if (error !== link.last_error) projectChanged(ctx, projectId);
}

/** Opens the board a project is connected to, checking the token still reaches it. */
async function openLinked(ctx: Ctx, url: string, link: LinkRow): Promise<Board> {
  const token = unseal(ctx.config.secretKey, link.sealed_token);
  if (!token) throw new BoardError("The saved board token can't be read any more. Connect the board again.");
  const project = one<{ slug: string }>(ctx.db, "SELECT slug FROM projects WHERE id = ?", link.project_id)!;
  const call = await openBoard(url, token);
  const found = shaped(z.array(BoardProject), await call("list_projects")).find((p) => p.key === link.board_project);
  if (!found) throw new BoardError(`The board token can't see the project ${link.board_project} any more`);
  return {
    call,
    link,
    columns: JSON.parse(link.columns) as Columns,
    members: found.members,
    tasksUrl: (slug) => `${ctx.config.baseUrl}/p/${project.slug}/d/${slug}?tab=tasks`,
  };
}

const MIRROR_SQL = `SELECT t.id, t.title, t.notes, t.assignee, t.due_date, t.status, t.deferred_reason, t.ticket, t.ticket_synced, d.slug, d.title AS document_title
  FROM tasks t JOIN documents d ON d.id = t.document_id`;

/** The board member a task's assignee is, or "": a ticket can't be assigned to anyone else. */
const memberFor = (board: Board, t: MirrorRow) => board.members.find((m) => m.toLowerCase() === t.assignee.toLowerCase()) ?? "";
const descriptionFor = (board: Board, t: MirrorRow) =>
  [t.notes, `From "${t.document_title}" in the documents library: ${board.tasksUrl(t.slug)}`].filter(Boolean).join("\n\n");

/** Tasks being sent right now, so two requests at once can't make two tickets of one task. */
const sending = new Set<string>();

/**
 * Sends the chosen tasks to the connected board, one ticket each, and connects them. Tasks that
 * already have a ticket are left out. If the board refuses partway, the ones sent stay connected.
 *
 * A task whose title a ticket on the board already has is connected to that ticket, not sent as
 * a second one: boards are often filled by hand from the same list before the project is
 * connected. The ticket is left as it is, and the next sync brings its state to the task.
 */
export async function sendToBoard(ctx: Ctx, actor: Actor, slug: string, ids: string[]) {
  const { project } = loadProject(ctx, actor, slug, "editor");
  const url = boardUrl(ctx);
  const link = linkOf(ctx, project.id);
  if (!link) throw badRequest("Connect this project to a board first, in its settings");
  // Only tasks the person can see, through this project, and not of documents in the trash.
  const tasks = all<MirrorRow>(
    ctx.db,
    `${MIRROR_SQL} WHERE d.project_id = ? AND d.deleted_at IS NULL AND ${draftVisibleSql("d")}
       AND t.id IN (${ids.map(() => "?").join(", ")}) ORDER BY d.title COLLATE NOCASE, d.id, t.position`,
    project.id,
    ...draftParams(actor),
    ...ids,
  );
  const fresh = tasks.filter((t) => !t.ticket && !sending.has(t.id));
  let sent = 0;
  let matched = 0;
  for (const t of fresh) sending.add(t.id);
  try {
    const board = fresh.length ? await openLinked(ctx, url, link) : null;
    const unclaimed = fresh.length ? await unclaimedTickets(ctx, board!) : new Map<string, z.infer<typeof Ticket>>();
    for (const t of fresh) {
      const member = memberFor(board!, t);
      // A status the board has no column for starts in To do and stays there until it has one.
      const column = board!.columns[t.status] ? t.status : "todo";
      const existing = unclaimed.get(titleKey(t.title));
      if (existing) unclaimed.delete(titleKey(t.title));
      const made =
        existing ??
        shaped(
          Ticket,
          await board!.call("create_ticket", {
            project: link.board_project,
            board: link.board,
            column: board!.columns[column],
            type: "task",
            title: boardTitle(t.title),
            description: descriptionFor(board!, t),
            ...(member ? { assignee: member } : {}),
            ...(t.due_date ? { due: t.due_date } : {}),
          }),
        );
      if (existing) matched++;
      // For a ticket that was already there, the task's own values are the starting point, so
      // whatever differs on the board counts as the board's change and comes here at the next sync.
      const synced: Synced = { title: existing?.title ?? boardTitle(t.title), status: existing ? t.status : column, assignee: member, due: t.due_date, notes: t.notes };
      run(
        ctx.db,
        "UPDATE tasks SET ticket = ?, ticket_url = ?, ticket_synced = ? WHERE id = ?",
        made.key,
        /^https?:\/\//.test(made.url ?? "") ? made.url! : null, // it becomes a link in the UI
        JSON.stringify(synced),
        t.id,
      );
      sent++;
    }
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    throw badRequest(sent ? `${sent} of ${fresh.length} sent, then: ${err.message}` : err.message);
  } finally {
    for (const t of fresh) sending.delete(t.id);
    if (sent) {
      audit(ctx, actor, "tasks.sent_to_board", "project", project.id, { board: `${link.board_project}/${link.board}`, sent });
      boardTouched(project.id); // anything edited while they were being sent
      projectChanged(ctx, project.id);
    }
  }
  return { sent, matched, alreadyConnected: tasks.length - fresh.length };
}

/** Titles that differ only in case or spacing are the same title. */
const titleKey = (title: string) => boardTitle(title).replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The board's tickets no task is connected to yet, by title. Only the 200 the board lists, and
 * a title two tickets share is left out: there is no telling which one a task means.
 */
async function unclaimedTickets(ctx: Ctx, board: Board): Promise<Map<string, z.infer<typeof Ticket>>> {
  const { link } = board;
  const listed = shaped(z.object({ tickets: z.array(Ticket) }), await board.call("list_tickets", { project: link.board_project, board: link.board, limit: 200 }));
  const claimed = new Set(all<{ ticket: string }>(ctx.db, "SELECT ticket FROM tasks WHERE ticket IS NOT NULL").map((r) => r.ticket));
  const byTitle = new Map<string, z.infer<typeof Ticket>>();
  const shared = new Set<string>();
  for (const ticket of listed.tickets) {
    const key = titleKey(ticket.title);
    if (byTitle.has(key)) shared.add(key);
    byTitle.set(key, ticket);
  }
  for (const [key, ticket] of byTitle) if (shared.has(key) || claimed.has(ticket.key)) byTitle.delete(key);
  return byTitle;
}

/** Returns the first thing that went wrong with a single task, or null. Throws when the board can't be used at all. */
async function mirror(ctx: Ctx, url: string, link: LinkRow): Promise<string | null> {
  // Tasks of documents in the trash wait until the document is back.
  const ids = all<{ id: string }>(
    ctx.db,
    `SELECT t.id FROM tasks t JOIN documents d ON d.id = t.document_id
     WHERE d.project_id = ? AND d.deleted_at IS NULL AND t.ticket IS NOT NULL ORDER BY t.created_at, t.position`,
    link.project_id,
  );
  if (!ids.length) return null;
  const board = await openLinked(ctx, url, link);
  const listed = shaped(z.object({ tickets: z.array(Ticket) }), await board.call("list_tickets", { project: link.board_project, board: link.board, limit: 200 }));
  const tickets = new Map(listed.tickets.map((t) => [t.key, t]));
  let changed = false;
  const errors: string[] = [];
  for (const { id } of ids) {
    try {
      changed = (await mirrorTask(ctx, board, tickets, id)) || changed;
    } catch (err) {
      if (!(err instanceof BoardError)) throw err;
      errors.push(err.message);
      if (errors.length >= 3) break; // the board is down or refusing: the rest would fail the same way
    }
  }
  if (changed) projectChanged(ctx, link.project_id);
  return errors[0] ?? null;
}

/** Carries each side's changes to a connected task to the other. Returns whether the task changed. */
async function mirrorTask(ctx: Ctx, board: Board, tickets: Map<string, z.infer<typeof Ticket>>, id: string): Promise<boolean> {
  // Read now, not before the sync began: someone may have edited it while earlier tasks were sent.
  const t = one<MirrorRow>(ctx.db, `${MIRROR_SQL} WHERE t.id = ?`, id);
  if (!t?.ticket || !t.ticket_synced) return false;
  const { call, columns } = board;
  const member = memberFor(board, t);
  const save = (synced: Synced) => run(ctx.db, "UPDATE tasks SET ticket_synced = ? WHERE id = ?", JSON.stringify(synced), t.id);

  let ticket = tickets.get(t.ticket);
  if (!ticket) {
    // Past the 200 the list gives, on another board, or deleted: only the first two can be read.
    try {
      ticket = shaped(Ticket, await call("get_ticket", { ticket: t.ticket }));
    } catch (err) {
      if (err instanceof BoardError) return false;
      throw err;
    }
  }
  const base = JSON.parse(t.ticket_synced) as Synced;
  const next: Synced = { ...base };
  const sets: string[] = [];
  const values: (string | null)[] = [];
  const push: Record<string, string> = {};
  let moveTo: string | null = null;

  const title = ticket.title.replace(/\s+/g, " ").trim();
  if (ticket.title !== base.title && title) {
    sets.push("title = ?");
    values.push(title);
    next.title = ticket.title;
  } else if (boardTitle(t.title) !== base.title) {
    push.title = next.title = boardTitle(t.title);
  }

  // A column that stands for no status (Triage, In review) says nothing about where the task stands.
  const there = STATUSES.find((s) => columns[s] === ticket.column);
  if (there && there !== base.status) {
    // Why it was deferred, or taken up again, is on the board: the reason kept here no longer holds.
    sets.push("status = ?", there === "done" ? "completed_at = COALESCE(completed_at, ?)" : "completed_at = ?", "deferred_reason = ''", "board_rank = NULL");
    values.push(there, there === "done" ? now() : null);
    next.status = there;
    next.reason = "";
  } else if (t.status !== base.status && columns[t.status]) {
    moveTo = columns[t.status];
    next.status = t.status;
  }
  // The ticket says why it sits in the deferred column: the reason given here is posted on it, once.
  const pulled = !!there && there !== base.status;
  const reason = !pulled && t.status === "deferred" ? t.deferred_reason : "";
  const explain = reason && reason !== (base.reason ?? "") ? reason : null;
  if (!pulled) next.reason = reason;

  const assignee = ticket.assignee ?? "";
  if (assignee !== base.assignee) {
    sets.push("assignee = ?");
    values.push(assignee);
    next.assignee = assignee;
  } else if (member !== base.assignee) {
    push.assignee = member || "none";
    next.assignee = member;
  }

  // A due date the board writes some other way is left alone, not mistaken for none.
  const due = ticket.due ? (/^\d{4}-\d{2}-\d{2}/.exec(ticket.due)?.[0].slice(0, 10) ?? undefined) : null;
  if (due !== undefined) {
    if (due !== base.due) {
      sets.push("due_date = ?");
      values.push(due);
      next.due = due;
    } else if (t.due_date !== base.due) {
      push.due = t.due_date ?? "none";
      next.due = t.due_date;
    }
  }

  if (t.notes !== base.notes) {
    push.description = descriptionFor(board, t);
    next.notes = t.notes;
  }

  // What the board changed is kept first, so a refused send doesn't lose it.
  if (sets.length) {
    run(ctx.db, `UPDATE tasks SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`, ...values, now(), t.id);
    save({ ...base, ...(sets.includes("title = ?") ? { title: next.title } : {}), ...(there && there !== base.status ? { status: there } : {}), ...(assignee !== base.assignee ? { assignee } : {}), ...(due !== undefined && due !== base.due ? { due } : {}) });
  }
  if (Object.keys(push).length) await call("update_ticket", { ticket: t.ticket, ...push });
  if (moveTo) await call("move_ticket", { ticket: t.ticket, column: moveTo });
  if (explain) await call("add_comment", { ticket: t.ticket, text: `Deferred: ${explain}` });
  if (JSON.stringify(next) !== t.ticket_synced) save(next);
  return sets.length > 0;
}

// ------------------------------------------------------------------------ worker

/** One project per step: one with a change to send, else the one that has waited longest for its round. */
async function syncNext(ctx: Ctx): Promise<boolean> {
  for (const id of dirty) {
    dirty.delete(id);
    if (!linkOf(ctx, id)) continue;
    await syncProject(ctx, id);
    return true;
  }
  const due = one<{ project_id: string }>(
    ctx.db,
    `SELECT l.project_id FROM board_links l JOIN projects p ON p.id = l.project_id
     WHERE p.archived_at IS NULL AND (l.synced_at IS NULL OR l.synced_at < ?) ORDER BY l.synced_at LIMIT 1`,
    new Date(Date.now() - POLL_MS).toISOString(),
  );
  if (!due) return false;
  await syncProject(ctx, due.project_id);
  return true;
}

export function startBoardSync(ctx: Ctx): () => void {
  if (!ctx.config.boardUrl) return () => {};
  const worker = startWorker("Board sync", () => syncNext(ctx));
  return () => worker.stop();
}
