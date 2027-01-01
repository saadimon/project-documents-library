import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type DragEvent, type UIEvent } from "react";
import { Link } from "react-router";
import { api, paths, type Task, type TaskStatus } from "../api";
import { shortDate, TASK_STATUS_LABELS as LABELS, today } from "../format";
import { Button, ErrorBox } from "./ui";

const COLUMNS: TaskStatus[] = ["todo", "doing", "done", "deferred"];

/** Where a dragged card would land: in this column, above the card with this id, or at the end. */
interface Place {
  status: TaskStatus;
  before: string | null;
}

/** A column's cards from the top: the ones someone placed, then the rest in the list's order. */
const inOrder = (tasks: Task[], status: TaskStatus) =>
  tasks
    .filter((t) => t.status === status)
    .sort((a, b) =>
      a.rank === b.rank
        ? 0
        : a.rank === null
          ? 1
          : b.rank === null
            ? -1
            : a.rank - b.rank,
    );

const hiding = new WeakMap<Element, number>();
/**
 * Shows how far a column is scrolled while it is scrolled, and hides that again a moment
 * after. The browser's own scroll bar is off: it would keep a blank strip beside the cards.
 * The mark drawn here, the element after the list, lies over the column's edge instead.
 */
function showScrollBar(e: UIEvent<HTMLElement>) {
  const list = e.currentTarget;
  const thumb = list.nextElementSibling as HTMLElement;
  const shown = list.clientHeight / list.scrollHeight;
  thumb.style.height = `${shown * list.clientHeight}px`;
  thumb.style.top = `${list.offsetTop + (list.scrollTop / list.scrollHeight) * list.clientHeight}px`;
  thumb.dataset.scrolling = "";
  window.clearTimeout(hiding.get(list));
  hiding.set(
    list,
    window.setTimeout(() => delete thumb.dataset.scrolling, 800),
  );
}

/**
 * Tasks as a board: a column per status. A card is dragged to another column to change its
 * status, and up or down to change its place; the order is the project's, the same for
 * everyone. Dragging needs a mouse, so each card also has arrows that change its place from
 * the keyboard or a touch screen; there, a card's status is changed in the list. Deferring
 * asks for the reason first, as it does in the list.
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
  const [over, setOver] = useState<Place | null>(null);
  const key = ["tasks", project];
  const move = useMutation({
    mutationFn: (m: Place & { id: string }) =>
      api.patch(`${paths.project(project)}/tasks/${m.id}`, {
        status: m.status,
        before: m.before,
      }),
    // The card lands at once; the list is read again afterwards, which also undoes a move that failed.
    onMutate: async (m) => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueriesData<{ tasks: Task[] }>({ queryKey: key }, (d) => {
        if (!d) return d;
        // The column as it will be numbered: the card put in above `before`, or at the end.
        const column = inOrder(d.tasks, m.status)
          .map((t) => t.id)
          .filter((id) => id !== m.id);
        const at = m.before === null ? -1 : column.indexOf(m.before);
        column.splice(at < 0 ? column.length : at, 0, m.id);
        return {
          ...d,
          tasks: d.tasks.map((t) =>
            column.includes(t.id)
              ? { ...t, status: m.status, rank: column.indexOf(t.id) }
              : t,
          ),
        };
      });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  const moveTo = (task: Task | undefined, place: Place) => {
    if (!task || place.before === task.id) return;
    // Deferring asks why first; the card then joins the end of that column.
    if (place.status === "deferred" && task.status !== "deferred")
      onDefer(task);
    else move.mutate({ id: task.id, ...place });
  };
  // Where the card is let go decides its place; `over` only draws the line while it is carried.
  const drop = (place: Place) => {
    moveTo(
      tasks.find((t) => t.id === dragging),
      place,
    );
    setDragging(null);
    setOver(null);
  };

  return (
    <>
      <ErrorBox error={move.error} title="The task couldn't be moved" />
      <div className="task-board">
        {COLUMNS.map((status) => {
          const list = inOrder(tasks, status);
          const here = dragging && over?.status === status ? over : null;
          return (
            <section
              key={status}
              className={here ? "task-column task-column-over" : "task-column"}
              aria-label={`${LABELS[status]}: ${list.length}`}
              onDragOver={(e) => {
                if (!dragging) return;
                e.preventDefault();
                // Over the column but no card: the end of it.
                setOver({ status, before: null });
              }}
              onDrop={(e) => {
                e.preventDefault();
                drop({ status, before: null });
              }}
            >
              <h2 className="task-column-head">
                <span className={`task-key task-part-${status}`} aria-hidden />
                {LABELS[status]} <span className="muted">{list.length}</span>
              </h2>
              <ul
                className={
                  here && here.before === null
                    ? "task-cards task-cards-end"
                    : "task-cards"
                }
                onScroll={showScrollBar}
              >
                {list.map((t, i) => {
                  // The upper half of a card means above it, the lower half above the next one.
                  const placeAt = (e: DragEvent<HTMLLIElement>): Place => {
                    const box = e.currentTarget.getBoundingClientRect();
                    return {
                      status,
                      before:
                        e.clientY < box.top + box.height / 2
                          ? t.id
                          : (list[i + 1]?.id ?? null),
                    };
                  };
                  return (
                    <li
                      key={t.id}
                      className={[
                        "task-card",
                        dragging === t.id ? "task-card-dragging" : "",
                        here?.before === t.id ? "task-card-target" : "",
                      ]
                        .join(" ")
                        .trim()}
                      draggable={canEdit}
                      onDragOver={(e) => {
                        if (!dragging) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setOver(placeAt(e));
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        drop(placeAt(e));
                      }}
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
                        {showDocument && (
                          <Link
                            to={`/p/${project}/d/${t.document.slug}?tab=tasks`}
                          >
                            {t.document.title}
                          </Link>
                        )}
                        {t.assignee && <span>{t.assignee}</span>}
                        {t.dueDate && (
                          <span
                            className={
                              status !== "done" && t.dueDate < today()
                                ? "danger-text"
                                : undefined
                            }
                          >
                            Due {shortDate(t.dueDate)}
                          </span>
                        )}
                        {t.ticket && (
                          <span>
                            <span className="task-card-connected" role="img" aria-label="Connected" title="Connected" />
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
                      {status === "deferred" && t.deferredReason && (
                        <p className="task-reason">{t.deferredReason}</p>
                      )}
                      {canEdit && (
                        <div className="task-card-actions">
                          <span className="task-card-buttons">
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Move ${t.title} up`}
                              title="Move up"
                              disabled={i === 0}
                              onClick={() =>
                                moveTo(t, { status, before: list[i - 1]!.id })
                              }
                            >
                              ↑
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Move ${t.title} down`}
                              title="Move down"
                              disabled={i === list.length - 1}
                              onClick={() =>
                                moveTo(t, {
                                  status,
                                  before: list[i + 2]?.id ?? null,
                                })
                              }
                            >
                              ↓
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Edit ${t.title}`}
                              title="Edit"
                              onClick={() => onEdit(t)}
                            >
                              ✎
                            </Button>
                          </span>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              <span className="task-scroll-thumb" aria-hidden />
            </section>
          );
        })}
      </div>
    </>
  );
}
