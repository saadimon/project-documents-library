import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, paths, type Task, type TaskStatus } from "../api";
import { shortDate, TASK_STATUS_LABELS as LABELS, today } from "../format";
import { Button, ErrorBox } from "./ui";

const COLUMNS: TaskStatus[] = ["todo", "doing", "done", "deferred"];

/**
 * Tasks as a board: a column per status, and a card moves by being dragged to another column.
 * Dragging needs a mouse, so each card also has a menu that does the same from the keyboard
 * or a touch screen. Deferring asks for the reason first, as it does in the list.
 */
export function TaskBoard({
  project,
  tasks,
  canEdit,
  showDocument,
  onEdit,
  onDefer,
}: {
  project: string;
  tasks: Task[];
  canEdit: boolean;
  /** On a project's board, say which document each task is from. */
  showDocument: boolean;
  onEdit: (task: Task) => void;
  onDefer: (task: Task) => void;
}) {
  const qc = useQueryClient();
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const key = ["tasks", project];
  const move = useMutation({
    mutationFn: (m: { id: string; status: TaskStatus }) => api.patch(`${paths.project(project)}/tasks/${m.id}`, { status: m.status }),
    // The card lands at once; the list is read again afterwards, which also undoes a move that failed.
    onMutate: async (m) => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueriesData<{ tasks: Task[] }>({ queryKey: key }, (d) => d && { ...d, tasks: d.tasks.map((t) => (t.id === m.id ? { ...t, status: m.status } : t)) });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  const moveTo = (task: Task | undefined, status: TaskStatus) => {
    if (!task || task.status === status) return;
    if (status === "deferred") onDefer(task);
    else move.mutate({ id: task.id, status });
  };
  const drop = (status: TaskStatus) => {
    moveTo(tasks.find((t) => t.id === dragging), status);
    setDragging(null);
    setOver(null);
  };

  return (
    <>
      <ErrorBox error={move.error} title="The task couldn't be moved" />
      <div className="task-board">
        {COLUMNS.map((status) => {
          const list = tasks.filter((t) => t.status === status);
          return (
            <section
              key={status}
              className={over === status && dragging ? "task-column task-column-over" : "task-column"}
              aria-label={`${LABELS[status]}: ${list.length}`}
              onDragOver={(e) => {
                if (!dragging) return;
                e.preventDefault();
                setOver(status);
              }}
              onDrop={(e) => {
                e.preventDefault();
                drop(status);
              }}
            >
              <h2 className="task-column-head">
                <span className={`task-key task-part-${status}`} aria-hidden />
                {LABELS[status]} <span className="muted">{list.length}</span>
              </h2>
              <ul className="task-cards">
                {list.map((t) => (
                  <li
                    key={t.id}
                    className={dragging === t.id ? "task-card task-card-dragging" : "task-card"}
                    draggable={canEdit}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", t.title);
                      e.dataTransfer.effectAllowed = "move";
                      setDragging(t.id);
                    }}
                    onDragEnd={() => {
                      setDragging(null);
                      setOver(null);
                    }}
                  >
                    <p className="task-title">{t.title}</p>
                    <div className="task-meta">
                      {showDocument && <Link to={`/p/${project}/d/${t.document.slug}?tab=tasks`}>{t.document.title}</Link>}
                      {t.assignee && <span>{t.assignee}</span>}
                      {t.dueDate && <span className={status !== "done" && t.dueDate < today() ? "danger-text" : undefined}>Due {shortDate(t.dueDate)}</span>}
                      {t.ticket &&
                        (t.ticket.url ? (
                          <a href={t.ticket.url} target="_blank" rel="noreferrer">
                            {t.ticket.key}
                          </a>
                        ) : (
                          <span>{t.ticket.key}</span>
                        ))}
                    </div>
                    {status === "deferred" && t.deferredReason && <p className="task-reason">{t.deferredReason}</p>}
                    {canEdit && (
                      <div className="task-card-actions">
                        <select className="input input-sm" aria-label={`Move ${t.title} to`} value={t.status} onChange={(e) => moveTo(t, e.target.value as TaskStatus)}>
                          {COLUMNS.map((s) => (
                            <option key={s} value={s}>
                              {LABELS[s]}
                            </option>
                          ))}
                        </select>
                        <Button size="sm" variant="ghost" onClick={() => onEdit(t)}>
                          Edit
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </>
  );
}
