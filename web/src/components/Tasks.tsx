import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api, paths, qs, type EngineChoice, type Engines, type Task, type TaskProgress, type TaskStatus } from "../api";
import { pluralize } from "../format";
import { useBoard, useTasks } from "../queries";
import { SendToBoardDialog } from "./Board";
import { ModelMenu } from "./ModelMenu";
import { Badge, Button, ConfirmDialog, CopyButton, Dialog, Empty, ErrorBox, Field, Spinner } from "./ui";

type Show = "open" | "done" | "deferred" | "all";
const STATUS_LABELS: Record<TaskStatus, string> = { todo: "To do", doing: "In progress", done: "Done", deferred: "Deferred" };
const isOpen = (t: Task) => t.status === "todo" || t.status === "doing";

/** The order a report reads in: what is finished first, then what is moving, waiting and set aside. */
const REPORT_ORDER: TaskStatus[] = ["done", "doing", "todo", "deferred"];

function countTasks(tasks: Task[]): TaskProgress {
  const p: TaskProgress = { todo: 0, doing: 0, done: 0, deferred: 0, total: tasks.length };
  for (const t of tasks) p[t.status]++;
  return p;
}

/**
 * How far a list of tasks has got: one bar split by status, with each count written out beside
 * its colour so nothing is told by colour alone. Deferred tasks count towards the total: they
 * are still owed, only not now.
 */
function ProgressReport({ progress: p, compact }: { progress: TaskProgress; compact?: boolean }) {
  if (!p.total) return null;
  const summary = REPORT_ORDER.map((s) => `${p[s]} ${STATUS_LABELS[s].toLowerCase()}`).join(", ");
  return (
    <div className={compact ? "task-report task-report-compact" : "task-report"}>
      {!compact && (
        <p className="task-report-head">
          <strong>{Math.round((p.done / p.total) * 100)}% done</strong>
          <span className="muted">
            {" "}
            · {p.done} of {pluralize(p.total, "task")}
          </span>
        </p>
      )}
      <div className="task-bar" role="img" aria-label={`Of ${pluralize(p.total, "task")}: ${summary}`}>
        {REPORT_ORDER.filter((s) => p[s]).map((s) => (
          <span key={s} className={`task-bar-part task-part-${s}`} style={{ flexGrow: p[s] }} title={`${STATUS_LABELS[s]}: ${p[s]}`} />
        ))}
      </div>
      <ul className="task-legend">
        {REPORT_ORDER.map((s) => (
          <li key={s}>
            <span className={`task-key task-part-${s}`} aria-hidden />
            {STATUS_LABELS[s]} <strong>{p[s]}</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Asks why a task is being deferred, so whoever reads the list or the board knows. */
function DeferDialog({ project, task, onClose }: { project: string; task: Task; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState(task.deferredReason);
  const defer = useMutation({
    mutationFn: () => api.patch(`${paths.project(project)}/tasks/${task.id}`, { status: "deferred", deferredReason: reason }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["tasks", project] });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={task.status === "deferred" ? "Why it is deferred" : "Defer task"}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="defer-task" busy={defer.isPending}>
            {task.status === "deferred" ? "Save" : "Defer"}
          </Button>
        </>
      }
    >
      <form
        id="defer-task"
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          defer.mutate();
        }}
      >
        <p>
          <strong>{task.title}</strong>
        </p>
        <Field label="Why isn't it being worked on?" hint={task.ticket ? `Shown with the task, and posted on ${task.ticket.key} on the board.` : "Shown with the task. Give it another status to take it up again."}>
          {(id) => <textarea id={id} className="input" rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} required autoFocus />}
        </Field>
        <ErrorBox error={defer.error} />
      </form>
    </Dialog>
  );
}

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, in local time
const shortDate = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { dateStyle: "medium" });

/**
 * Starts finding a document's tasks. With one engine set up it starts right away; with both
 * it asks which, and with neither it says how to get one.
 */
export function GenerateTasksButton({
  project,
  slug,
  engines,
  busy,
  variant,
  onStarted,
}: {
  project: string;
  slug: string;
  engines: Engines | undefined;
  /** Already being found. */
  busy?: boolean;
  variant?: "primary";
  onStarted?: () => void;
}) {
  const qc = useQueryClient();
  const [asking, setAsking] = useState(false);
  const generate = useMutation({
    mutationFn: (run: { engine: EngineChoice; model?: string }) => api.post(`${paths.document(project, slug)}/tasks/generate`, run),
    onSuccess: () => {
      setAsking(false);
      void qc.invalidateQueries({ queryKey: ["tasks", project] });
      void qc.invalidateQueries({ queryKey: ["activity"] });
      onStarted?.();
    },
    onError: () => setAsking(true), // the dialog shows why
  });
  const choices: EngineChoice[] = [...(engines?.claude ? ["claude"] : []), ...(engines?.others ?? []).map((o) => o.id), ...(engines?.local ? ["local"] : [])];
  const only = choices.length === 1 ? choices[0]! : null;
  return (
    <>
      <span className="split">
        <Button variant={variant} busy={busy || generate.isPending} onClick={() => (only ? generate.mutate({ engine: only }) : setAsking(true))}>
          Generate tasks
        </Button>
        {only === "claude" && <ModelMenu variant={variant} disabled={busy || generate.isPending} onPick={(model) => generate.mutate({ engine: "claude", model })} />}
      </span>
      <Dialog open={asking} onClose={() => setAsking(false)} title="Generate tasks">
        <div className="stack">
          {engines && choices.length ? (
            <>
              <p>Reads the document and lists what it asks people to do. It runs in the background, and tasks already on the list stay as they are.</p>
              <div className="task-engines">
                {engines.claude && (
                  <span className="split">
                    <Button variant="primary" onClick={() => generate.mutate({ engine: "claude" })} busy={generate.isPending && generate.variables.engine === "claude"}>
                      Use Claude ({engines.claude.model})
                    </Button>
                    <ModelMenu variant="primary" disabled={generate.isPending} onPick={(model) => generate.mutate({ engine: "claude", model })} />
                  </span>
                )}
                {engines.others.map((o) => (
                  <Button key={o.id} variant={engines.claude ? "secondary" : "primary"} onClick={() => generate.mutate({ engine: o.id })} busy={generate.isPending && generate.variables.engine === o.id}>
                    Use {o.name} ({o.model})
                  </Button>
                ))}
                {engines.local && (
                  <Button onClick={() => generate.mutate({ engine: "local" })} busy={generate.isPending && generate.variables.engine === "local"}>
                    Use the local model ({engines.local.model})
                  </Button>
                )}
              </div>
              {(engines.claude || engines.others.length > 0) && engines.local && (
                <p className="hint">Claude and other providers use your own API keys. The local model is free but can take several minutes.</p>
              )}
            </>
          ) : (
            <p>
              Add your Claude API key in <Link to="/settings">Settings</Link>, or ask Claude to add this document's tasks through the MCP connector.
            </p>
          )}
          <ErrorBox error={generate.error} />
        </div>
      </Dialog>
    </>
  );
}

function ExportDialog({ open, onClose, project, document, show, tasks }: { open: boolean; onClose: () => void; project: string; document?: string; show: Show; tasks: Task[] }) {
  const href = (format: "csv" | "md") => `/api${paths.project(project)}/tasks/export${qs({ format, document, status: show === "all" ? undefined : show })}`;
  return (
    <Dialog open={open} onClose={onClose} title={`Export ${pluralize(tasks.length, "task")}`}>
      <ul className="task-exports">
        <li>
          <div>
            <strong>CSV file</strong>
            <p className="hint">For boards that import CSV, such as Jira, Asana, Notion, ClickUp and monday.com, and for spreadsheets.</p>
          </div>
          <a className="btn btn-secondary" href={href("csv")} download>
            Download
          </a>
        </li>
        <li>
          <div>
            <strong>Markdown checklist</strong>
            <p className="hint">For GitHub or GitLab issues, wikis and notes.</p>
          </div>
          <a className="btn btn-secondary" href={href("md")} download>
            Download
          </a>
        </li>
        <li>
          <div>
            <strong>Plain list</strong>
            <p className="hint">One title per line. Paste it into a new Trello card or a to-do app to make one card per task.</p>
          </div>
          <CopyButton text={tasks.map((t) => t.title).join("\n")} label="Copy" />
        </li>
      </ul>
      <p className="hint">With the MCP connector, an assistant such as Claude can also copy these tasks to a board it is connected to.</p>
    </Dialog>
  );
}

function EditTaskDialog({ project, task, onClose }: { project: string; task: Task; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ title: task.title, notes: task.notes, assignee: task.assignee, dueDate: task.dueDate ?? "" });
  const save = useMutation({
    mutationFn: () => api.patch(`${paths.project(project)}/tasks/${task.id}`, { ...f, dueDate: f.dueDate || null }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["tasks", project] });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Edit task"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="edit-task" busy={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form
        id="edit-task"
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label="Task">{(id) => <input id={id} className="input" maxLength={300} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} required />}</Field>
        <Field label="Notes">{(id) => <textarea id={id} className="input" rows={4} maxLength={5000} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />}</Field>
        <Field label="Assignee" hint="Any name; they don't need an account.">
          {(id) => <input id={id} className="input" maxLength={100} value={f.assignee} onChange={(e) => setF({ ...f, assignee: e.target.value })} />}
        </Field>
        <Field label="Due date">{(id) => <input id={id} className="input" type="date" value={f.dueDate} onChange={(e) => setF({ ...f, dueDate: e.target.value })} />}</Field>
        <ErrorBox error={save.error} />
      </form>
    </Dialog>
  );
}

function TaskItem({
  project,
  task: t,
  canEdit,
  latest,
  onEdit,
  onDefer,
  onDelete,
}: {
  project: string;
  task: Task;
  canEdit: boolean;
  latest?: number;
  onEdit: () => void;
  onDefer: () => void;
  onDelete: () => void;
}) {
  const qc = useQueryClient();
  const setStatus = useMutation({
    mutationFn: (status: TaskStatus) => api.patch(`${paths.project(project)}/tasks/${t.id}`, { status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tasks", project] }),
  });
  const status = setStatus.isPending ? setStatus.variables : t.status;
  const done = status === "done";
  return (
    <li className={done ? "task task-done" : "task"}>
      <input
        type="checkbox"
        className="task-check"
        aria-label={`Done: ${t.title}`}
        checked={done}
        disabled={!canEdit || setStatus.isPending}
        onChange={(e) => setStatus.mutate(e.target.checked ? "done" : "todo")}
      />
      <div className="task-main">
        <p className="task-title">{t.title}</p>
        {t.notes && <p className="task-notes">{t.notes}</p>}
        <div className="task-meta">
          {!canEdit && status === "doing" && <Badge tone="info">In progress</Badge>}
          {status === "deferred" && <Badge tone="warn">Deferred</Badge>}
          {t.assignee && <span>{t.assignee}</span>}
          {t.dueDate && <span className={!done && t.dueDate < today() ? "danger-text" : undefined}>Due {shortDate(t.dueDate)}</span>}
          {latest !== undefined && t.version !== latest && <span>From v{t.version}</span>}
          {t.model && <span title="May contain mistakes">Found by {t.model}</span>}
          {t.ticket && (
            <span>
              <Badge tone="ok" title="Changes here and on the board follow each other">
                Connected
              </Badge>{" "}
              {t.ticket.url ? (
                <a href={t.ticket.url} target="_blank" rel="noreferrer">
                  {t.ticket.key}
                </a>
              ) : (
                t.ticket.key
              )}
            </span>
          )}
        </div>
        {status === "deferred" && (
          <p className="task-reason">
            {t.deferredReason || (t.ticket ? `No reason given here. ${t.ticket.key} on the board may say why.` : "No reason given.")}{" "}
            {canEdit && (
              <button type="button" className="link-btn" onClick={onDefer}>
                {t.deferredReason ? "Change" : "Add a reason"}
              </button>
            )}
          </p>
        )}
        <ErrorBox error={setStatus.error} />
      </div>
      {canEdit && (
        <div className="task-actions">
          <select className="input input-sm" aria-label={`Status of ${t.title}`} value={status} disabled={setStatus.isPending} onChange={(e) => (e.target.value === "deferred" ? onDefer() : setStatus.mutate(e.target.value as TaskStatus))}>
            {(Object.keys(STATUS_LABELS) as TaskStatus[]).map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
          <Button size="sm" variant="ghost" onClick={onEdit}>
            Edit
          </Button>
          <Button size="sm" variant="ghost" className="danger-text" onClick={onDelete}>
            Delete
          </Button>
        </div>
      )}
    </li>
  );
}

function AddTask({ project, slug }: { project: string; slug: string }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState("");
  const add = useMutation({
    mutationFn: () => api.post(`${paths.document(project, slug)}/tasks`, { title }),
    onSuccess: () => {
      setTitle("");
      void qc.invalidateQueries({ queryKey: ["tasks", project] });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (title.trim()) add.mutate();
  };
  return (
    <form className="stack" onSubmit={submit}>
      <div className="task-add">
        <input className="input" aria-label="New task" placeholder="Add a task" maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} />
        <Button type="submit" busy={add.isPending} disabled={!title.trim()}>
          Add
        </Button>
      </div>
      <ErrorBox error={add.error} />
    </form>
  );
}

/** The tasks of one document, or of a whole project grouped by document. */
export function Tasks({
  project,
  document,
  canEdit,
  engines,
}: {
  project: string;
  document?: { slug: string; latestVersion: number };
  canEdit: boolean;
  engines?: Engines;
}) {
  const qc = useQueryClient();
  const query = useTasks(project, document?.slug);
  // A project's list is for what is left to do; a document's shows how far it has got.
  const [show, setShow] = useState<Show>(document ? "all" : "open");
  const [exporting, setExporting] = useState(false);
  const board = useBoard(project).data?.link;
  const [sending, setSending] = useState(false);
  const [editing, setEditing] = useState<Task | null>(null);
  const [deferring, setDeferring] = useState<Task | null>(null);
  const [deleting, setDeleting] = useState<Task | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`${paths.project(project)}/tasks/${id}`),
    onSuccess: () => {
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ["tasks", project] });
    },
  });
  const [clearing, setClearing] = useState(false);
  const clear = useMutation({
    mutationFn: () => api.delete(`${paths.project(project)}/tasks${qs({ document: document?.slug })}`),
    onSuccess: () => {
      setClearing(false);
      void qc.invalidateQueries({ queryKey: ["tasks", project] });
    },
  });

  if (query.isPending) return <Spinner label="Loading tasks" />;
  if (query.isError) return <ErrorBox error={query.error} />;
  const { tasks: all, running } = query.data;
  const open = all.filter(isOpen);
  const progress = countTasks(all);
  const shown = show === "all" ? all : show === "open" ? open : all.filter((t) => t.status === show);
  // A project's report also says how each document stands; it counts all of a document's tasks, not only those shown.
  const perDocument = new Map<string, Task[]>();
  if (!document) for (const t of all) perDocument.set(t.document.slug, [...(perDocument.get(t.document.slug) ?? []), t]);
  const groups = new Map<string, Task[]>();
  for (const t of shown) groups.set(t.document.slug, [...(groups.get(t.document.slug) ?? []), t]);

  const finding = running && (
    <p className="muted summary-status" role="status">
      <span className="spinner" aria-hidden /> Tasks are being found by {running}…
    </p>
  );
  return (
    <div className="tasks">
      {all.length === 0 ? (
        finding || (
          <Empty title="No tasks yet">
            <p>{document ? "Find what this document asks people to do, or add tasks yourself." : "Open a document and choose Generate tasks. They are all listed here."}</p>
            {document && canEdit && <GenerateTasksButton project={project} slug={document.slug} engines={engines} variant="primary" />}
          </Empty>
        )
      ) : (
        <>
          <ProgressReport progress={progress} />
          <div className="task-toolbar">
            <select className="input input-sm" aria-label="Show" value={show} onChange={(e) => setShow(e.target.value as Show)}>
              <option value="open">Open ({open.length})</option>
              <option value="done">Done ({progress.done})</option>
              <option value="deferred">Deferred ({progress.deferred})</option>
              <option value="all">All ({all.length})</option>
            </select>
            <div className="task-toolbar-actions">
              {canEdit && (
                <Button size="sm" variant="ghost" className="danger-text" onClick={() => setClearing(true)} disabled={!!running}>
                  Delete all
                </Button>
              )}
              {canEdit && board && (
                <Button size="sm" onClick={() => setSending(true)} disabled={!shown.length}>
                  Send to board
                </Button>
              )}
              <Button size="sm" onClick={() => setExporting(true)} disabled={!shown.length}>
                Export
              </Button>
            </div>
          </div>
          {finding}
          {shown.length === 0 && <Empty title={show === "open" ? "Nothing left to do" : show === "deferred" ? "Nothing deferred" : "Nothing done yet"} />}
          {[...groups.values()].map((list) => (
            <section key={list[0]!.document.slug} aria-label={list[0]!.document.title}>
              {!document && (
                <h2 className="task-group">
                  <Link to={`/p/${project}/d/${list[0]!.document.slug}?tab=tasks`}>{list[0]!.document.title}</Link>
                </h2>
              )}
              {!document && <ProgressReport compact progress={countTasks(perDocument.get(list[0]!.document.slug) ?? [])} />}
              <ul className="task-list">
                {list.map((t) => (
                  <TaskItem
                    key={t.id}
                    project={project}
                    task={t}
                    canEdit={canEdit}
                    latest={document?.latestVersion}
                    onEdit={() => setEditing(t)}
                    onDefer={() => setDeferring(t)}
                    onDelete={() => setDeleting(t)}
                  />
                ))}
              </ul>
            </section>
          ))}
        </>
      )}
      {document && canEdit && <AddTask project={project} slug={document.slug} />}

      <ExportDialog open={exporting} onClose={() => setExporting(false)} project={project} document={document?.slug} show={show} tasks={shown} />
      {sending && board && <SendToBoardDialog project={project} board={board} tasks={shown.filter((t) => !t.ticket)} onClose={() => setSending(false)} />}
      {editing && <EditTaskDialog project={project} task={editing} onClose={() => setEditing(null)} />}
      {deferring && <DeferDialog project={project} task={deferring} onClose={() => setDeferring(null)} />}
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        title="Delete task?"
        confirmLabel="Delete"
        busy={remove.isPending}
        error={remove.error}
      >
        <p>
          This removes <strong>{deleting?.title}</strong> for everyone. It can't be undone.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={clearing}
        onClose={() => {
          setClearing(false);
          clear.reset();
        }}
        onConfirm={() => clear.mutate()}
        title={`Delete all ${pluralize(all.length, "task")}?`}
        confirmLabel="Delete all"
        danger
        busy={clear.isPending}
        error={clear.error}
      >
        <p>
          This removes every task {document ? "of this document" : "of every document in this project"} for everyone: {open.length} open,{" "}
          {progress.done} done and {progress.deferred} deferred. It can't be undone; export them first if you might need them.
        </p>
      </ConfirmDialog>
    </div>
  );
}
