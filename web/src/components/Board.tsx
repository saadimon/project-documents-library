import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, paths, type BoardChoice, type BoardColumns, type BoardSettings, type Task, type TaskStatus } from "../api";
import { pluralize } from "../format";
import { useBoard } from "../queries";
import { Button, ConfirmDialog, Dialog, ErrorBox, Field, Time } from "./ui";

const STATUS_LABELS: Record<TaskStatus, string> = { todo: "To do", doing: "In progress", done: "Done", deferred: "Deferred" };
const STATUSES = Object.keys(STATUS_LABELS) as TaskStatus[];

/** Project settings: which board this project's tasks can be sent to. */
export function BoardCard({ project }: { project: string }) {
  const qc = useQueryClient();
  const board = useBoard(project);
  const [token, setToken] = useState("");
  const [choices, setChoices] = useState<BoardChoice[] | null>(null);
  const [pick, setPick] = useState<{ project: string; board: string; columns: BoardColumns } | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const path = `${paths.project(project)}/board`;
  const done = (settings: BoardSettings) => {
    qc.setQueryData(["board", project], settings);
    void qc.invalidateQueries({ queryKey: ["tasks", project] });
  };

  const choose = (list: BoardChoice[], key: string, name?: string) => {
    const b = list.find((p) => p.key === key)?.boards.find((x) => !name || x.name === name);
    setPick(b ? { project: key, board: b.name, columns: b.suggested } : null);
  };
  const look = useMutation({
    mutationFn: () => api.post<{ projects: BoardChoice[] }>(`${path}/choices`, { token }),
    onSuccess: ({ projects }) => {
      setChoices(projects);
      const first = projects.find((p) => p.boards.length);
      if (first) choose(projects, first.key);
    },
  });
  const connect = useMutation({
    mutationFn: () => api.put<BoardSettings>(path, { ...pick, token }),
    onSuccess: (settings) => {
      done(settings);
      setToken("");
      setChoices(null);
      setPick(null);
    },
  });
  const sync = useMutation({ mutationFn: () => api.post<BoardSettings>(`${path}/sync`), onSuccess: done });
  const disconnect = useMutation({
    mutationFn: () => api.delete(path),
    onSuccess: () => {
      setDisconnecting(false);
      void qc.invalidateQueries({ queryKey: ["board", project] });
    },
  });

  if (!board.data?.available) return null;
  const link = board.data.link;
  const columns = choices?.find((p) => p.key === pick?.project)?.boards.find((b) => b.name === pick?.board)?.columns ?? [];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (choices && pick) connect.mutate();
    else look.mutate();
  };

  return (
    <section className="card card-pad">
      <h2>Task board</h2>
      {link ? (
        <div className="stack">
          <p className="muted">
            Connected to <strong>{link.board}</strong> in <strong>{link.project}</strong>. Editors choose which tasks to send from a Tasks tab. A task that was sent
            stays in step with its ticket: title, status, assignee and due date, from either side.
          </p>
          <p className="muted small">
            To do → {link.columns.todo} · In progress → {link.columns.doing} · Done → {link.columns.done}
            {link.columns.deferred ? ` · Deferred → ${link.columns.deferred}` : " · no column for Deferred"}
            {link.syncedAt && (
              <>
                {" "}
                · Last synced <Time iso={link.syncedAt} />
              </>
            )}
          </p>
          {link.error && <ErrorBox error={link.error} title="Last sync:" />}
          <ErrorBox error={sync.error ?? disconnect.error} />
          <div className="form-actions">
            <Button onClick={() => sync.mutate()} busy={sync.isPending}>
              Sync now
            </Button>
            <Button variant="ghost" className="danger-text" onClick={() => setDisconnecting(true)}>
              Disconnect
            </Button>
          </div>
        </div>
      ) : (
        <form className="form" onSubmit={submit}>
          <p className="muted">Connect this project to a board, so its tasks can be sent there and stay in step with their tickets.</p>
          <Field label="Board token" hint="Create one on the board's Account page. Tickets are made in that account's name. It is stored encrypted and never shown again.">
            {(id) => (
              <input
                id={id}
                className="input"
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                  setChoices(null);
                  setPick(null);
                }}
                required
              />
            )}
          </Field>
          {choices && !pick && <p className="muted">This token can't see any board.</p>}
          {choices && pick && (
            <>
              <Field label="Board">
                {(id) => (
                  <select
                    id={id}
                    className="input"
                    value={`${pick.project}\n${pick.board}`}
                    onChange={(e) => {
                      const [key, name] = e.target.value.split("\n");
                      choose(choices, key!, name);
                    }}
                  >
                    {choices.flatMap((p) =>
                      p.boards.map((b) => (
                        <option key={`${p.key}\n${b.name}`} value={`${p.key}\n${b.name}`}>
                          {p.name} ({p.key}): {b.name}
                        </option>
                      )),
                    )}
                  </select>
                )}
              </Field>
              {STATUSES.map((s) => (
                <Field
                  key={s}
                  label={`Column for "${STATUS_LABELS[s]}"`}
                  hint={s === "deferred" ? "Where tickets wait that aren't being worked on. The reason given for deferring a task is posted on its ticket." : undefined}
                >
                  {(id) => (
                    <select id={id} className="input" value={pick.columns[s]} onChange={(e) => setPick({ ...pick, columns: { ...pick.columns, [s]: e.target.value } })} required={s !== "deferred"}>
                      <option value="">{s === "deferred" ? "None" : "Choose a column"}</option>
                      {columns.map((c) => (
                        <option key={c}>{c}</option>
                      ))}
                    </select>
                  )}
                </Field>
              ))}
            </>
          )}
          <ErrorBox error={look.error ?? connect.error} />
          <div className="form-actions">
            <Button type="submit" variant="primary" busy={look.isPending || connect.isPending} disabled={!!choices && !pick}>
              {choices ? "Connect" : "Find boards"}
            </Button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={disconnecting}
        onClose={() => setDisconnecting(false)}
        onConfirm={() => disconnect.mutate()}
        title="Disconnect the board?"
        confirmLabel="Disconnect"
        busy={disconnect.isPending}
        error={disconnect.error}
      >
        <p>Tasks and tickets stop following each other. Nothing is deleted on either side, and the saved token is removed.</p>
      </ConfirmDialog>
    </section>
  );
}

/** Choosing which of the tasks shown go to the board. Those already connected aren't offered. */
export function SendToBoardDialog({ project, board, tasks, onClose }: { project: string; board: NonNullable<BoardSettings["link"]>; tasks: Task[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [chosen, setChosen] = useState(() => new Set(tasks.map((t) => t.id)));
  const send = useMutation({
    mutationFn: () => api.post<{ sent: number }>(`${paths.project(project)}/board/tasks`, { tasks: [...chosen] }),
    onSuccess: onClose,
    // Some may have gone through before the board refused.
    onSettled: () => qc.invalidateQueries({ queryKey: ["tasks", project] }),
  });
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (!next.delete(id)) next.add(id);
    setChosen(next);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Send to ${board.board} in ${board.project}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => send.mutate()} busy={send.isPending} disabled={!chosen.size}>
            Send {pluralize(chosen.size, "task")}
          </Button>
        </>
      }
    >
      <div className="stack">
        {tasks.length === 0 ? (
          <p>Every task shown is already connected to the board.</p>
        ) : (
          <>
            <p className="hint">Each becomes a ticket and stays connected to it: later changes on either side show up on the other. A task the board already has a ticket for, by title, is connected to that ticket.</p>
            <label className="board-pick">
              <input type="checkbox" checked={chosen.size === tasks.length} onChange={(e) => setChosen(new Set(e.target.checked ? tasks.map((t) => t.id) : []))} />
              <strong>All {tasks.length}</strong>
            </label>
            <ul className="board-picks">
              {tasks.map((t) => (
                <li key={t.id}>
                  <label className="board-pick">
                    <input type="checkbox" checked={chosen.has(t.id)} onChange={() => toggle(t.id)} />
                    <span>
                      {t.title}
                      <span className="hint"> · {STATUS_LABELS[t.status]}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        <ErrorBox error={send.error} />
      </div>
    </Dialog>
  );
}
