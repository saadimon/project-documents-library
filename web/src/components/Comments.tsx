import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, paths, type DocumentComment } from "../api";
import { useComments, useMe, usePeople } from "../queries";
import { MentionBox } from "./MentionBox";
import { Button, ConfirmDialog, Empty, ErrorBox, Spinner, Time } from "./ui";

const MAX = 5000;

/** A document's discussion. New comments attach to the version on screen. */
export function Comments({
  project,
  slug,
  version,
  canComment,
  onViewVersion,
}: {
  project: string;
  slug: string;
  version: number;
  canComment: boolean;
  onViewVersion: (v: number) => void;
}) {
  const qc = useQueryClient();
  const comments = useComments(project, slug);
  const me = useMe().data?.user.id;
  // Everyone who can open the document, but not the writer: naming yourself tells nobody.
  const people = (usePeople(project, slug, canComment).data ?? []).filter((p) => p.id !== me);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [deleting, setDeleting] = useState<DocumentComment | null>(null);
  const base = `${paths.document(project, slug)}/comments`;
  const refresh = () => void qc.invalidateQueries({ queryKey: ["comments", project, slug] });

  const post = useMutation({
    mutationFn: () => api.post(base, { body: draft, version }),
    onSuccess: () => {
      setDraft("");
      refresh();
    },
  });
  const edit = useMutation({
    mutationFn: (e: { id: string; body: string }) => api.patch(`${base}/${e.id}`, { body: e.body }),
    onSuccess: () => {
      setEditing(null);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`${base}/${id}`),
    onSuccess: () => {
      setDeleting(null);
      refresh();
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (draft.trim()) post.mutate();
  };

  if (comments.isPending) return <Spinner />;
  if (comments.isError) return <ErrorBox error={comments.error} />;

  return (
    <div className="comments">
      {comments.data.length === 0 ? (
        <Empty title="No comments yet">
          <p>Notes here are visible to everyone who can see this document, and to AI assistants that read it through MCP.</p>
        </Empty>
      ) : (
        <ol className="comment-list">
          {comments.data.map((c) => (
            <li key={c.id} className="comment">
              <div className="comment-head">
                <strong>{c.author.name}</strong>
                <span className="muted small">
                  <Time iso={c.createdAt} />
                  {c.editedAt && " (edited)"}
                </span>
                {c.version !== null && (
                  <button type="button" className="version-chip" onClick={() => onViewVersion(c.version!)} title={`View v${c.version}`}>
                    v{c.version}
                  </button>
                )}
                <span className="comment-actions">
                  {c.canEdit && editing?.id !== c.id && (
                    <Button size="sm" variant="ghost" onClick={() => setEditing({ id: c.id, body: c.body })}>
                      Edit
                    </Button>
                  )}
                  {c.canDelete && (
                    <Button size="sm" variant="ghost" className="danger-text" onClick={() => setDeleting(c)}>
                      Delete
                    </Button>
                  )}
                </span>
              </div>
              {editing?.id === c.id ? (
                <form
                  className="stack"
                  onSubmit={(e) => {
                    e.preventDefault();
                    edit.mutate(editing);
                  }}
                >
                  <MentionBox
                    aria-label="Edit comment"
                    rows={3}
                    maxLength={MAX}
                    people={people}
                    value={editing.body}
                    onChange={(body) => setEditing({ id: c.id, body })}
                    autoFocus
                  />
                  <ErrorBox error={edit.error} />
                  <div className="form-actions">
                    <Button size="sm" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                    <Button size="sm" variant="primary" type="submit" busy={edit.isPending} disabled={!editing.body.trim()}>
                      Save
                    </Button>
                  </div>
                </form>
              ) : (
                <p className="comment-body">{c.body}</p>
              )}
            </li>
          ))}
        </ol>
      )}

      {canComment && (
        <form className="comment-form stack" onSubmit={submit}>
          <MentionBox
            aria-label="New comment"
            placeholder={`Comment on v${version}… Type @ to tell someone`}
            rows={3}
            maxLength={MAX}
            people={people}
            value={draft}
            onChange={setDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(e);
            }}
          />
          <ErrorBox error={post.error} />
          <div className="form-actions">
            <span className="muted small">Ctrl/⌘ + Enter to send</span>
            <Button variant="primary" type="submit" busy={post.isPending} disabled={!draft.trim()}>
              Comment
            </Button>
          </div>
        </form>
      )}

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        title="Delete comment?"
        confirmLabel="Delete"
        busy={remove.isPending}
        error={remove.error}
      >
        <p>This removes the comment for everyone. It can't be undone.</p>
      </ConfirmDialog>
    </div>
  );
}
