import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, paths, qs } from "../api";
import { Button } from "./ui";

interface Watching {
  project: boolean;
  document: boolean;
  /** Whether the project's email is on for this person; null when the server sends none. */
  email: boolean | null;
}

/**
 * Follows a project, or one document of it: the person is then told about new versions, new
 * documents and comments, on their Notifications page.
 */
export function WatchButton({ project, document }: { project: string; document?: string }) {
  const qc = useQueryClient();
  const key = ["watch", project, document ?? null];
  const path = `${paths.project(project)}/watch`;
  const state = useQuery({ queryKey: key, queryFn: () => api.get<Watching>(`${path}${qs({ document })}`) });
  const on = document ? state.data?.document : state.data?.project;
  const toggle = useMutation({
    mutationFn: () => api.put<Watching>(path, { document, watching: !on }),
    onSuccess: (next) => qc.setQueryData(key, next),
  });
  const email = useMutation({
    mutationFn: () => api.put<Watching>(path, { email: !state.data?.email }),
    onSuccess: (next) => qc.setQueryData(key, next),
  });
  if (!state.data) return null;
  // A watched project already covers its documents.
  const covered = !!document && state.data.project && !state.data.document;
  const title = covered
    ? "You watch this project, so you already hear about this document"
    : on
      ? "Stop hearing about this"
      : document
        ? "Hear about new versions of this document and comments on it"
        : "Hear about new documents, new versions and comments in this project";
  return (
    <>
      {/* Email is asked for project by project, and is off until then. */}
      {!document && state.data.email !== null && (
        <Button
          aria-pressed={state.data.email}
          title={
            state.data.email
              ? "Stop this project's email"
              : "Also email me: documents other people add here while I watch, and reminders of tasks due in my name"
          }
          busy={email.isPending}
          onClick={() => email.mutate()}
        >
          {state.data.email ? "Email on" : "Email off"}
        </Button>
      )}
      <Button aria-pressed={!!on} title={title} busy={toggle.isPending} onClick={() => toggle.mutate()}>
        {on ? "Watching" : covered ? "Watching project" : "Watch"}
      </Button>
    </>
  );
}
