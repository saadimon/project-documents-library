import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

/** What the server's event stream sends: see GET /api/events. */
type LiveEvent = { project?: string; activity?: true; notifications?: true };

/** Queries about one project (its slug is the second part of their key), and lists that span projects. */
const PER_PROJECT = new Set(["project", "document", "versions", "text", "comments", "tasks", "board", "brief"]);
const ACROSS = new Set(["search", "projects", "tags"]);

/**
 * Keeps the open page current: when someone else, an assistant or a background job changes
 * something this person can see, the lists and pages showing it are fetched again. The
 * browser reconnects the stream by itself; the queries' own slow polling covers the gaps.
 */
export function useLiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    const source = new EventSource("/api/events");
    // Several changes to one project in a moment become one round of fetching.
    const changed = new Set<string>();
    let timer: number | undefined;
    const refresh = () => {
      timer = undefined;
      const projects = new Set(changed);
      changed.clear();
      void qc.invalidateQueries({
        predicate: ({ queryKey: [kind, project] }) =>
          ACROSS.has(kind as string) || (PER_PROJECT.has(kind as string) && projects.has(project as string)),
      });
    };
    source.onmessage = (e) => {
      const event = JSON.parse(e.data as string) as LiveEvent;
      if (event.activity) void qc.invalidateQueries({ queryKey: ["activity"] });
      if (event.notifications) void qc.invalidateQueries({ queryKey: ["notifications"] });
      if (event.project) {
        changed.add(event.project);
        timer ??= window.setTimeout(refresh, 300);
      }
    };
    return () => {
      source.close();
      window.clearTimeout(timer);
    };
  }, [qc]);
}
