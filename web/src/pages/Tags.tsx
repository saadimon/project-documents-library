import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api } from "../api";
import { normalizeTag } from "../components/TagInput";
import { Button, ConfirmDialog, Dialog, Empty, ErrorBox, Field, PageHeader, Spinner, TagChip } from "../components/ui";
import { pluralize } from "../format";
import { invalidateArtifacts, useMe, useTags } from "../queries";

export function TagsPage() {
  const { data: me } = useMe();
  const tags = useTags();
  const qc = useQueryClient();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);
  const isAdmin = me?.user.role === "admin" && !me.readOnly;

  const rename = useMutation({
    mutationFn: (v: { from: string; to: string }) =>
      api.patch<{ name: string; merged: boolean }>(`/tags/${encodeURIComponent(v.from)}`, { name: v.to }),
    onSuccess: () => {
      invalidateArtifacts(qc);
      setRenaming(null);
    },
  });
  const del = useMutation({
    mutationFn: (name: string) => api.delete(`/tags/${encodeURIComponent(name)}`),
    onSuccess: () => {
      invalidateArtifacts(qc);
      setDeleting(null);
    },
  });

  // Group key:value tags by key, so "client:acme" and "client:globex" sit together.
  const groups = new Map<string, { name: string; count: number }[]>();
  for (const t of tags.data ?? []) {
    const key = t.name.includes(":") ? t.name.split(":")[0]! : "";
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  const target = normalizeTag(newName);
  const merging = !!tags.data?.some((t) => t.name === target && t.name !== renaming);

  return (
    <div className="page">
      <PageHeader title="Tags">
        <p className="muted">
          Tags are shared by every project. Use <code>key:value</code> tags such as <code>status:final</code> or <code>client:acme</code> to group them.
          Counts include only artifacts you can see.
        </p>
      </PageHeader>
      {tags.isPending ? (
        <Spinner />
      ) : tags.isError ? (
        <ErrorBox error={tags.error} />
      ) : tags.data.length === 0 ? (
        <Empty title="No tags yet">Add tags to artifacts to group them across projects.</Empty>
      ) : (
        <div className="tag-groups">
          {ordered.map(([key, list]) => (
            <section key={key || "plain"} className="card card-pad">
              <h2>{key ? `${key}:` : "Other tags"}</h2>
              <ul className="tag-table">
                {list.map((t) => (
                  <li key={t.name}>
                    <TagChip tag={t.name} to={`/search?tag=${encodeURIComponent(t.name)}`} />
                    <Link className="muted small" to={`/search?tag=${encodeURIComponent(t.name)}`}>
                      {pluralize(t.count, "artifact")}
                    </Link>
                    {isAdmin && (
                      <span className="row-actions">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            rename.reset();
                            setNewName(t.name);
                            setRenaming(t.name);
                          }}
                        >
                          Rename
                        </Button>
                        <Button size="sm" variant="ghost" className="danger-text" onClick={() => setDeleting(t.name)}>
                          Delete
                        </Button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      <Dialog
        open={renaming !== null}
        onClose={() => setRenaming(null)}
        title={`Rename ${renaming ?? ""}`}
        footer={
          <>
            <Button onClick={() => setRenaming(null)}>Cancel</Button>
            <Button
              variant="primary"
              busy={rename.isPending}
              disabled={!target || target === renaming}
              onClick={() => renaming && rename.mutate({ from: renaming, to: target })}
            >
              {merging ? "Merge tags" : "Rename"}
            </Button>
          </>
        }
      >
        <Field label="New name" hint={merging ? `"${target}" already exists. Artifacts tagged ${renaming} will be retagged ${target}.` : "Renames the tag on every artifact, in every project."}>
          {(id) => <input id={id} className="input" value={newName} onChange={(e) => setNewName(e.target.value)} autoFocus />}
        </Field>
        <ErrorBox error={rename.error} />
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && del.mutate(deleting)}
        title="Delete tag?"
        confirmLabel="Delete tag"
        busy={del.isPending}
        error={del.error}
      >
        <p>
          This removes <strong>{deleting}</strong> from every artifact in every project, including ones you can't see. The artifacts themselves are kept.
        </p>
      </ConfirmDialog>
    </div>
  );
}
