import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError, DOCUMENT_TYPES, paths, type DocumentType, type Project, type ProjectRole, type Visibility } from "../api";
import { DocumentList, NoMatches } from "../components/DocumentList";
import { SaveDocumentDialog } from "../components/SaveDocumentDialog";
import { UploadFilesDialog } from "../components/UploadFilesDialog";
import { useFileDrop } from "../fileDrop";
import { Badge, Button, ConfirmDialog, Empty, ErrorBox, Field, PageHeader, Spinner, TagChip, Tabs } from "../components/ui";
import { BoardCard } from "../components/Board";
import { Ask } from "../components/Ask";
import { WatchButton } from "../components/WatchButton";
import { Brief } from "../components/Brief";
import { Tasks } from "../components/Tasks";
import { pluralize, TYPE_LABELS } from "../format";
import { invalidateDocuments, useDirectory, useMe, useMembers, useProject, useTasks } from "../queries";
import { VisibilityFields } from "./Home";

type Tab = "documents" | "brief" | "ask" | "tasks" | "members" | "settings" | "trash";

/** Keeps a text input responsive while only updating the URL after typing pauses. */
export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function FilterBar({
  q,
  setQ,
  type,
  setType,
  tags,
  removeTag,
  extra,
}: {
  q: string;
  setQ: (q: string) => void;
  type: string;
  setType: (t: DocumentType | "") => void;
  tags: string[];
  removeTag: (t: string) => void;
  extra?: React.ReactNode;
}) {
  const [draft, setDraft] = useState(q);
  const debounced = useDebounced(draft);
  useEffect(() => setDraft(q), [q]);
  useEffect(() => {
    if (debounced !== q) setQ(debounced);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced]);
  return (
    <div className="filter-bar">
      <input
        className="input filter-search"
        type="search"
        placeholder="Filter by text"
        aria-label="Filter by text"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <select className="input filter-type" aria-label="Type" value={type} onChange={(e) => setType(e.target.value as DocumentType | "")}>
        <option value="">All types</option>
        {DOCUMENT_TYPES.map((t) => (
          <option key={t} value={t}>
            {TYPE_LABELS[t]}
          </option>
        ))}
      </select>
      {extra}
      {tags.length > 0 && (
        <div className="tag-list" aria-label="Tag filters">
          {tags.map((t) => (
            <TagChip key={t} tag={t} onRemove={() => removeTag(t)} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Reads and writes list filters (q, type, tag) in the URL so filtered views can be shared. */
export function useFilterParams() {
  const [params, setParams] = useSearchParams();
  const update = (fn: (p: URLSearchParams) => void) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        fn(next);
        return next;
      },
      { replace: true },
    );
  return {
    params,
    update,
    q: params.get("q") ?? "",
    type: (params.get("type") ?? "") as DocumentType | "",
    tags: params.getAll("tag"),
    setQ: (q: string) => update((p) => (q ? p.set("q", q) : p.delete("q"))),
    setType: (t: string) => update((p) => (t ? p.set("type", t) : p.delete("type"))),
    addTagHref: (tag: string) => {
      const next = new URLSearchParams(params);
      if (!next.getAll("tag").includes(tag)) next.append("tag", tag);
      return `?${next}`;
    },
    removeTag: (tag: string) =>
      update((p) => {
        const rest = p.getAll("tag").filter((t) => t !== tag);
        p.delete("tag");
        rest.forEach((t) => p.append("tag", t));
      }),
    clear: () =>
      update((p) => {
        p.delete("q");
        p.delete("type");
        p.delete("tag");
      }),
  };
}

function DocumentsTab({ project, canEdit, onNew }: { project: Project; canEdit: boolean; onNew: () => void }) {
  const f = useFilterParams();
  const filtered = Boolean(f.q || f.type || f.tags.length);
  return (
    <>
      <FilterBar q={f.q} setQ={f.setQ} type={f.type} setType={f.setType} tags={f.tags} removeTag={f.removeTag} />
      <DocumentList
        filters={{ project: project.slug, q: f.q, type: f.type, tags: f.tags }}
        tagHref={f.addTagHref}
        empty={
          filtered ? (
            <NoMatches onClear={f.clear} />
          ) : (
            <Empty title="No documents in this project yet">
              <p>Upload documents here, or save them from an AI assistant through MCP.</p>
              {canEdit && (
                <Button variant="primary" onClick={onNew}>
                  Add a document
                </Button>
              )}
            </Empty>
          )
        }
      />
    </>
  );
}

function TrashTab({ project }: { project: Project }) {
  const qc = useQueryClient();
  const restore = useMutation({
    mutationFn: (slug: string) => api.post(`${paths.document(project.slug, slug)}/restore`),
    onSuccess: () => invalidateDocuments(qc),
  });
  return (
    <>
      <p className="muted">Deleted documents keep all their versions and can be restored by any editor.</p>
      <ErrorBox error={restore.error} />
      <DocumentList
        filters={{ project: project.slug, deleted: true }}
        tagHref={(t) => `?tag=${encodeURIComponent(t)}`}
        empty={<Empty title="Nothing in the trash" />}
        action={(a) => (
          <Button size="sm" onClick={() => restore.mutate(a.slug)} busy={restore.isPending && restore.variables === a.slug}>
            Restore
          </Button>
        )}
      />
    </>
  );
}

function MembersTab({ project }: { project: Project }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useMe();
  const members = useMembers(project.slug);
  const directory = useDirectory();
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<ProjectRole>("editor");
  const isOwner = project.access === "owner";

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["members", project.slug] });
    void qc.invalidateQueries({ queryKey: ["project", project.slug] });
  };
  const setMember = useMutation({
    mutationFn: (v: { userId: string; role: ProjectRole }) => api.put(`${paths.project(project.slug)}/members/${v.userId}`, { role: v.role }),
    onSuccess: () => {
      setUserId("");
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`${paths.project(project.slug)}/members/${id}`),
    onSuccess: (_, id) => {
      refresh();
      if (id === me?.user.id && project.visibility === "private") navigate("/");
    },
  });

  if (members.isPending) return <Spinner />;
  if (members.isError) return <ErrorBox error={members.error} />;
  const memberIds = new Set(members.data.map((m) => m.userId));
  const candidates = (directory.data ?? []).filter((u) => !memberIds.has(u.id));

  return (
    <div className="stack">
      {project.visibility === "workspace" && (
        <p className="muted">This project is visible to the whole workspace. Everyone can view it; only members below can edit.</p>
      )}
      <ErrorBox error={setMember.error ?? remove.error} />
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {members.data.map((m) => (
              <tr key={m.userId}>
                <td>
                  {m.name}
                  {m.userId === me?.user.id && <span className="muted"> (you)</span>}
                </td>
                <td className="muted">{m.email}</td>
                <td>
                  {isOwner ? (
                    <select
                      className="input input-sm"
                      aria-label={`Role for ${m.name}`}
                      value={m.role}
                      onChange={(e) => setMember.mutate({ userId: m.userId, role: e.target.value as ProjectRole })}
                    >
                      <option value="owner">Owner</option>
                      <option value="editor">Editor</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  ) : (
                    <span className="role">{m.role}</span>
                  )}
                </td>
                <td className="actions">
                  {(isOwner || m.userId === me?.user.id) && (
                    <Button size="sm" variant="ghost" onClick={() => remove.mutate(m.userId)}>
                      {m.userId === me?.user.id ? "Leave" : "Remove"}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {isOwner && (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (userId) setMember.mutate({ userId, role });
          }}
        >
          <select className="input" aria-label="Person to add" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">{candidates.length ? "Add a person…" : "Everyone is already a member"}</option>
            {candidates.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name} ({u.email})
              </option>
            ))}
          </select>
          <select className="input" aria-label="Role" value={role} onChange={(e) => setRole(e.target.value as ProjectRole)}>
            <option value="editor">Editor</option>
            <option value="viewer">Viewer</option>
            <option value="owner">Owner</option>
          </select>
          <Button type="submit" variant="primary" disabled={!userId} busy={setMember.isPending}>
            Add member
          </Button>
        </form>
      )}
    </div>
  );
}

function SettingsTab({ project }: { project: Project }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [visibility, setVisibility] = useState<Visibility>(project.visibility);
  const [deleting, setDeleting] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [saved, setSaved] = useState(false);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["project", project.slug] });
    void qc.invalidateQueries({ queryKey: ["projects"] });
  };
  const update = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.patch(paths.project(project.slug), patch),
    onSuccess: () => {
      refresh();
      setSaved(true);
    },
  });
  const del = useMutation({
    mutationFn: () => api.delete(`${paths.project(project.slug)}?confirm=${encodeURIComponent(project.slug)}`),
    onSuccess: () => {
      invalidateDocuments(qc);
      navigate("/", { replace: true });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    update.mutate({ name, description, visibility });
  };

  return (
    <div className="stack settings-stack">
      <form className="form card card-pad" onSubmit={submit}>
        <h2>Details</h2>
        <Field label="Name">{(id) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} required />}</Field>
        <Field label="Slug" hint="Slugs are part of every document reference, so they never change.">
          {(id) => <input id={id} className="input" value={project.slug} disabled />}
        </Field>
        <Field label="Description">
          {(id) => <textarea id={id} className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <VisibilityFields value={visibility} onChange={setVisibility} />
        <ErrorBox error={update.error} />
        <div className="form-actions">
          {saved && !update.isPending && <span className="muted small">Saved</span>}
          <Button type="submit" variant="primary" busy={update.isPending}>
            Save changes
          </Button>
        </div>
      </form>

      <BoardCard project={project.slug} />

      <section className="card card-pad">
        <h2>{project.archived ? "Unarchive" : "Archive"}</h2>
        <p className="muted">
          {project.archived
            ? "This project is read-only and hidden from the project list. Unarchive it to make changes again."
            : "Archiving makes the project read-only and hides it from the project list and workspace search. Nothing is deleted."}
        </p>
        <Button onClick={() => update.mutate({ archived: !project.archived })} busy={update.isPending}>
          {project.archived ? "Unarchive project" : "Archive project"}
        </Button>
      </section>

      <section className="card card-pad danger-zone">
        <h2>Delete project</h2>
        <p className="muted">Permanently deletes this project, all of its documents and every version. This cannot be undone.</p>
        <Button variant="danger" onClick={() => setDeleting(true)}>
          Delete project
        </Button>
      </section>

      <ConfirmDialog
        open={deleting}
        onClose={() => {
          setDeleting(false);
          setConfirm("");
        }}
        onConfirm={() => del.mutate()}
        title="Delete project permanently?"
        confirmLabel="Delete forever"
        busy={del.isPending}
        error={del.error}
        confirmDisabled={confirm !== project.slug}
      >
        <p>
          This deletes <strong>{project.name}</strong> and {pluralize(project.documentCount, "document")}. Type <code>{project.slug}</code> to confirm.
        </p>
        <input className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="Project slug" autoFocus />
      </ConfirmDialog>
    </div>
  );
}

export function ProjectPage() {
  const { project: slug = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const { data: me } = useMe();
  const project = useProject(slug);
  const tasks = useTasks(slug);
  // The files being added: none yet for a blank form, one for the form filled from it, several for the list.
  const [adding, setAdding] = useState<File[] | null>(null);
  const canAdd = !!project.data && !me?.readOnly && !project.data.archived && (project.data.access === "owner" || project.data.access === "editor");
  const dropping = useFileDrop(canAdd && adding === null, setAdding);
  const tab = (params.get("tab") ?? "documents") as Tab;

  if (project.isPending) return <Spinner />;
  if (project.isError) {
    if (project.error instanceof ApiError && project.error.status === 404) {
      return <Empty title="Project not found">It may have been deleted, or you may not have access.</Empty>;
    }
    return <ErrorBox error={project.error} />;
  }
  const p = project.data;
  const writable = !me?.readOnly;
  const canEdit = writable && (p.access === "owner" || p.access === "editor");
  const isOwner = writable && p.access === "owner";

  const openTasks = tasks.data?.tasks.filter((t) => t.status === "todo" || t.status === "doing").length;
  const setTab = (t: Tab) => setParams(t === "documents" ? {} : { tab: t });

  return (
    <div className="page">
      <PageHeader
        title={p.name}
        crumbs={[{ label: "Projects", to: "/" }]}
        actions={
          <>
            {!me?.readOnly && <WatchButton project={p.slug} />}
            {canEdit && !p.archived && (
              <Button variant="primary" onClick={() => setAdding([])}>
                New document
              </Button>
            )}
          </>
        }
      >
        <div className="header-meta">
          <code className="ref">{p.slug}</code>
          <Badge tone={p.visibility === "workspace" ? "info" : "neutral"}>{p.visibility === "workspace" ? "Workspace" : "Private"}</Badge>
          {p.archived && <Badge tone="warn">Archived — read-only</Badge>}
          <span className="muted">{pluralize(p.documentCount, "document")}</span>
          <span className="muted">Your role: {p.access}</span>
        </div>
        {p.description && <p className="lede">{p.description}</p>}
      </PageHeader>

      <Tabs
        label="Project sections"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "documents", label: "Documents" },
          { id: "brief", label: "Brief" },
          { id: "ask", label: "Ask", hidden: !writable },
          { id: "tasks", label: openTasks ? `Tasks (${openTasks})` : "Tasks" },
          { id: "members", label: "Members" },
          { id: "trash", label: "Trash", hidden: !canEdit },
          { id: "settings", label: "Settings", hidden: !isOwner },
        ]}
      />

      <div className="tab-panel">
        {tab === "documents" && <DocumentsTab project={p} canEdit={canEdit && !p.archived} onNew={() => setAdding([])} />}
        {tab === "ask" && writable && <Ask project={p.slug} engines={me?.engines} />}
        {tab === "brief" && <Brief project={p.slug} canEdit={canEdit && !p.archived} engines={me?.engines} />}
        {tab === "tasks" && <Tasks project={p.slug} canEdit={canEdit && !p.archived} />}
        {tab === "members" && <MembersTab project={p} />}
        {tab === "trash" && canEdit && <TrashTab project={p} />}
        {tab === "settings" && isOwner && <SettingsTab key={p.id} project={p} />}
      </div>

      {/* Handing several files to the list closes this form, and a closing dialog calls onClose: that must not drop them. */}
      <SaveDocumentDialog open={adding !== null && adding.length < 2} onClose={() => setAdding((a) => (a && a.length > 1 ? a : null))} project={p.slug} initialFile={adding?.length === 1 ? adding[0] : undefined} onSeveral={setAdding} />
      {adding && adding.length > 1 && <UploadFilesDialog files={adding} onClose={() => setAdding(null)} project={p.slug} />}
      {dropping && (
        <div className="drop-overlay" aria-hidden>
          <p>Drop files to add them to {p.name}</p>
        </div>
      )}
    </div>
  );
}
