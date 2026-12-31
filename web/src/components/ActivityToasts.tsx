import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Link } from "react-router";
import { api, type Activity } from "../api";

/** How many notifications show at once; the rest wait their turn. */
const VISIBLE = 4;

/**
 * Notifications for background work the person started: drafts being filled in, summaries
 * being written, tasks being found. They follow the person around the app, a running one can be stopped,
 * and finished ones stay until dismissed, so nothing that finished while they were elsewhere goes unnoticed.
 */
export function ActivityToasts() {
  const qc = useQueryClient();
  const activity = useQuery({
    queryKey: ["activity"],
    queryFn: async () => (await api.get<{ activity: Activity[] }>("/activity")).activity,
    refetchInterval: (q) => (q.state.data?.some((a) => a.state === "running") ? 3000 : 30_000),
  });
  const stop = useMutation({
    mutationFn: (id: string) => api.post(`/activity/${id}/stop`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["activity"] }),
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => api.delete(`/activity/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["activity"] }),
  });

  // When a job finishes, refresh the pages it changed (titles, tags, summaries).
  const states = useRef(new Map<string, Activity["state"]>());
  useEffect(() => {
    let finished = false;
    for (const a of activity.data ?? []) {
      if (states.current.get(a.id) === "running" && a.state !== "running") finished = true;
      states.current.set(a.id, a.state);
    }
    if (finished) void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "me" && q.queryKey[0] !== "activity" });
  }, [activity.data, qc]);

  const items = activity.data ?? [];
  if (!items.length) return null;
  const shown = items.slice(0, VISIBLE);
  return (
    <div className="toasts" aria-live="polite" aria-label="Background work">
      {shown.map((a) => (
        <div key={a.id} className={`toast toast-${a.state}`} role="status">
          <span className={a.state === "running" ? "spinner" : "toast-icon"} aria-hidden>
            {a.state === "done" ? "✓" : a.state === "failed" ? "!" : a.state === "stopped" ? "■" : null}
          </span>
          <div className="toast-body">
            <div className="toast-title">
              {a.kind === "draft" ? (a.state === "done" ? "Draft ready: " : "Draft: ") : a.kind === "tasks" ? "Tasks: " : a.kind === "brief" ? "Project brief: " : "Summary: "}
              <Link to={a.kind === "brief" ? `/p/${a.project}?tab=brief` : `/p/${a.project}/d/${a.slug}${a.kind === "tasks" ? "?tab=tasks" : ""}`} onClick={() => a.state !== "running" && dismiss.mutate(a.id)}>
                {a.title}
              </Link>
            </div>
            <div className="toast-message">{a.state === "running" ? `${a.message}…` : a.message}</div>
          </div>
          {a.state === "running" ? (
            <button type="button" className="toast-stop" disabled={stop.isPending && stop.variables === a.id} onClick={() => stop.mutate(a.id)}>
              Stop
            </button>
          ) : (
            <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => dismiss.mutate(a.id)}>
              ×
            </button>
          )}
        </div>
      ))}
      {items.length > VISIBLE && <div className="toast-more muted small">and {items.length - VISIBLE} more</div>}
    </div>
  );
}
