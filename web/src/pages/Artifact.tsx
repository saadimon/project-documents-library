import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  api,
  ApiError,
  ARTIFACT_TYPES,
  isTextual,
  paths,
  type ArtifactDetail,
  type ArtifactType,
  type Version,
} from "../api";
import { DiffView } from "../components/DiffView";
import { SaveArtifactDialog } from "../components/SaveArtifactDialog";
import { SourceView } from "../components/SourceView";
import { TagInput } from "../components/TagInput";
import {
  Button,
  ConfirmDialog,
  CopyButton,
  Dialog,
  Empty,
  ErrorBox,
  Field,
  PageHeader,
  Spinner,
  TagChip,
  Tabs,
  Time,
  TypeBadge,
} from "../components/ui";
import { bytes, dateTime, TYPE_LABELS } from "../format";
import { invalidateArtifacts, useArtifact, useComments, useContent, useMe, usePreviewLink, useProject, useVersions } from "../queries";
import { Comments } from "../components/Comments";
import { ShareDialog } from "../components/ShareDialog";

type Tab = "preview" | "source" | "history" | "diff" | "comments";

const PREVIEW_NOTES: Partial<Record<ArtifactType, string>> = {
  react: "Rendered in a sandbox with React 19 and Tailwind loaded from public CDNs (esm.sh, unpkg, jsDelivr).",
  mermaid: "Rendered in a sandbox with Mermaid from jsDelivr.",
  html: "Runs in a sandbox on a separate origin: it can't see your session or this app's data.",
};

function PreviewFrame({ project, slug, version, type, title }: { project: string; slug: string; version: number; type: ArtifactType; title: string }) {
  const link = usePreviewLink(project, slug, version, true);
  const [reloads, setReloads] = useState(0);
  if (link.isPending) return <Spinner label="Preparing preview" />;
  if (link.isError) return <ErrorBox error={link.error} />;
  return (
    <div className="preview">
      <div className="preview-toolbar">
        <span className="muted small">{PREVIEW_NOTES[type] ?? "Rendered in a sandbox on a separate origin."}</span>
        <div className="preview-actions">
          <Button size="sm" variant="ghost" onClick={() => setReloads((n) => n + 1)}>
            Reload
          </Button>
          <a className="btn btn-ghost btn-sm" href={link.data.url} target="_blank" rel="noopener noreferrer">
            Open in new tab
          </a>
        </div>
      </div>
      <div className="preview-frame-wrap">
        <iframe
          key={reloads}
          title={`Preview of ${title}`}
          src={link.data.url}
          className="preview-frame"
          // No allow-same-origin: the page always runs in an opaque origin.
          sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
          referrerPolicy="no-referrer"
          loading="lazy"
        />
      </div>
    </div>
  );
}

function SourceTab({ project, artifact, version }: { project: string; artifact: ArtifactDetail; version: Version }) {
  const textual = isTextual(version.mimeType);
  const content = useContent(project, artifact.slug, version.version, textual);
  if (version.mimeType.startsWith("image/") && !textual) {
    return (
      <div className="image-view">
        <img src={paths.content(project, artifact.slug, version.version)} alt={artifact.title} />
      </div>
    );
  }
  if (!textual) {
    return (
      <Empty title="Binary file">
        <p>
          {version.mimeType} · {bytes(version.size)}
        </p>
        <DownloadLink project={project} artifact={artifact} version={version} />
      </Empty>
    );
  }
  if (content.isPending) return <Spinner label="Loading source" />;
  if (content.isError) return <ErrorBox error={content.error} />;
  return (
    <div className="source">
      <div className="source-toolbar">
        <span className="muted small">
          {version.filename ?? version.mimeType} · {bytes(version.size)}
        </span>
        <CopyButton text={content.data} label="Copy source" />
      </div>
      <SourceView text={content.data} type={artifact.type} />
    </div>
  );
}

function DownloadLink({ project, artifact, version }: { project: string; artifact: ArtifactDetail; version: Version }) {
  return (
    <a className="btn btn-secondary" href={paths.content(project, artifact.slug, version.version)} download={version.filename ?? artifact.slug}>
      Download
    </a>
  );
}

function HistoryTab({
  versions,
  selected,
  onView,
  onCompare,
}: {
  versions: Version[];
  selected: number;
  onView: (v: number) => void;
  onCompare: (from: number, to: number) => void;
}) {
  return (
    <ol className="history">
      {versions.map((v, i) => {
        const prev = versions[i + 1];
        return (
          <li key={v.version} className={v.version === selected ? "history-item history-current" : "history-item"}>
            <div className="history-version">v{v.version}</div>
            <div className="history-main">
              <p className="history-message">{v.message || <span className="muted">No description</span>}</p>
              <p className="muted small">
                {v.createdBy.name} · <time title={dateTime(v.createdAt)}>{dateTime(v.createdAt)}</time> · {bytes(v.size)}
                {i === 0 && " · latest"}
              </p>
            </div>
            <div className="history-actions">
              {v.version !== selected && (
                <Button size="sm" variant="ghost" onClick={() => onView(v.version)}>
                  View
                </Button>
              )}
              {prev && (
                <Button size="sm" variant="ghost" onClick={() => onCompare(prev.version, v.version)}>
                  Compare with v{prev.version}
                </Button>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function DiffTab({
  project,
  slug,
  versions,
  from,
  to,
  setRange,
}: {
  project: string;
  slug: string;
  versions: Version[];
  from: number;
  to: number;
  setRange: (from: number, to: number) => void;
}) {
  const a = versions.find((v) => v.version === from);
  const b = versions.find((v) => v.version === to);
  const textual = !!a && !!b && isTextual(a.mimeType) && isTextual(b.mimeType);
  const before = useContent(project, slug, from, textual);
  const after = useContent(project, slug, to, textual);

  if (versions.length < 2) return <Empty title="Only one version so far">Save a new version to compare changes.</Empty>;
  const picker = (label: string, value: number, onChange: (v: number) => void) => (
    <label className="inline-field">
      <span>{label}</span>
      <select className="input input-sm" value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {versions.map((v) => (
          <option key={v.version} value={v.version}>
            v{v.version}
            {v.message ? ` — ${v.message.slice(0, 40)}` : ""}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="stack">
      <div className="diff-pickers">
        {picker("From", from, (v) => setRange(v, to))}
        {picker("To", to, (v) => setRange(from, v))}
      </div>
      {!a || !b ? (
        <ErrorBox error="Pick two versions to compare." />
      ) : !textual ? (
        <p className="notice">One of these versions is a binary file, so there is no text diff.</p>
      ) : before.isPending || after.isPending ? (
        <Spinner label="Loading versions" />
      ) : before.isError || after.isError ? (
        <ErrorBox error={before.error ?? after.error} />
      ) : (
        <DiffView before={before.data} after={after.data} />
      )}
    </div>
  );
}

function EditDetailsDialog({ open, onClose, project, artifact }: { open: boolean; onClose: () => void; project: string; artifact: ArtifactDetail }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(artifact.title);
  const [type, setType] = useState<ArtifactType>(artifact.type);
  const [description, setDescription] = useState(artifact.description);
  const [sourceUrl, setSourceUrl] = useState(artifact.sourceUrl ?? "");
  const save = useMutation({
    mutationFn: () =>
      api.patch(paths.artifact(project, artifact.slug), {
        title,
        type,
        description,
        sourceUrl: sourceUrl.trim() || null,
      }),
    onSuccess: () => {
      invalidateArtifacts(qc);
      void qc.invalidateQueries({ queryKey: ["preview"] });
      onClose();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Edit details"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="edit-artifact" busy={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form id="edit-artifact" className="form" onSubmit={submit}>
        <Field label="Title">{(id) => <input id={id} className="input" value={title} onChange={(e) => setTitle(e.target.value)} required />}</Field>
        <Field label="Type" hint="Changes how it previews. The stored content is not modified.">
          {(id) => (
            <select id={id} className="input" value={type} onChange={(e) => setType(e.target.value as ArtifactType)}>
              {ARTIFACT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Description">
          {(id) => <textarea id={id} className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <Field label="Source link">
          {(id) => <input id={id} className="input" type="url" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://claude.ai/chat/…" />}
        </Field>
        <ErrorBox error={save.error} />
      </form>
    </Dialog>
  );
}

function ArtifactTags({ project, artifact, canEdit }: { project: string; artifact: ArtifactDetail; canEdit: boolean }) {
  const qc = useQueryClient();
  const setTags = useMutation({
    mutationFn: (tags: string[]) => api.put(`${paths.artifact(project, artifact.slug)}/tags`, { tags }),
    onSuccess: () => invalidateArtifacts(qc),
  });
  if (!canEdit) {
    return artifact.tags.length ? (
      <div className="tag-list">
        {artifact.tags.map((t) => (
          <TagChip key={t} tag={t} to={`/search?tag=${encodeURIComponent(t)}`} />
        ))}
      </div>
    ) : null;
  }
  return (
    <div className="artifact-tags">
      <TagInput value={setTags.isPending ? (setTags.variables ?? artifact.tags) : artifact.tags} onChange={(tags) => setTags.mutate(tags)} />
      <ErrorBox error={setTags.error} />
    </div>
  );
}

export function ArtifactPage() {
  const { project: p = "", artifact: a = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const project = useProject(p);
  const artifact = useArtifact(p, a);
  const versions = useVersions(p, a);
  const [dialog, setDialog] = useState<"version" | "edit" | "delete" | "share" | null>(null);
  const comments = useComments(p, a);

  const del = useMutation({
    mutationFn: () => api.delete(paths.artifact(p, a)),
    onSuccess: () => {
      invalidateArtifacts(qc);
      navigate(`/p/${p}`);
    },
  });
  const restore = useMutation({
    mutationFn: () => api.post(`${paths.artifact(p, a)}/restore`),
    onSuccess: () => invalidateArtifacts(qc),
  });

  if (artifact.isPending) return <Spinner />;
  if (artifact.isError) {
    if (artifact.error instanceof ApiError && artifact.error.status === 404) {
      return (
        <Empty title="Artifact not found">
          <p>It may have been deleted, or you may not have access.</p>
          <Link to={`/p/${p}`}>Back to the project</Link>
        </Empty>
      );
    }
    return <ErrorBox error={artifact.error} />;
  }

  const art = artifact.data;
  const latest = art.latestVersion;
  const vParam = Number(params.get("v"));
  const selected = Number.isInteger(vParam) && vParam > 0 ? vParam : latest;
  const list = versions.data ?? [art.latest];
  const version = list.find((v) => v.version === selected);
  const tab = (params.get("tab") as Tab | null) ?? (art.previewable ? "preview" : "source");
  const canEdit = !me?.readOnly && (project.data?.access === "owner" || project.data?.access === "editor") && !project.data?.archived;
  const pinned = selected !== latest;

  const update = (changes: Record<string, string | number | null>) =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(changes)) {
        if (v === null) next.delete(k);
        else next.set(k, String(v));
      }
      return next;
    });

  const diffFrom = Number(params.get("from")) || Math.max(1, selected - 1);
  const diffTo = Number(params.get("to")) || selected;

  return (
    <div className="page">
      <PageHeader
        title={
          <>
            {art.title} <TypeBadge type={art.type} />
          </>
        }
        crumbs={[
          { label: "Projects", to: "/" },
          { label: project.data?.name ?? p, to: `/p/${p}` },
        ]}
        actions={
          <>
            {version && <DownloadLink project={p} artifact={art} version={version} />}
            {canEdit && !art.deleted && (
              <>
                <Button onClick={() => setDialog("share")}>Share</Button>
                <Button onClick={() => setDialog("edit")}>Edit details</Button>
                <Button variant="primary" onClick={() => setDialog("version")}>
                  New version
                </Button>
              </>
            )}
          </>
        }
      >
        <div className="header-meta">
          <code className="ref">{pinned ? `${art.ref}@v${selected}` : art.ref}</code>
          <CopyButton text={pinned ? `${art.ref}@v${selected}` : art.ref} label="Copy reference" />
          <label className="inline-field">
            <span className="sr-only">Version</span>
            <select className="input input-sm" value={selected} onChange={(e) => update({ v: Number(e.target.value) === latest ? null : e.target.value })}>
              {list.map((v) => (
                <option key={v.version} value={v.version}>
                  v{v.version}
                  {v.version === latest ? " (latest)" : ""}
                </option>
              ))}
            </select>
          </label>
          <span className="muted">
            Created by {art.createdBy.name} <Time iso={art.createdAt} /> · updated <Time iso={art.updatedAt} />
          </span>
          {art.sourceUrl && (
            <a href={art.sourceUrl} target="_blank" rel="noopener noreferrer">
              Source chat
            </a>
          )}
        </div>
        {art.description && <p className="lede">{art.description}</p>}
        <ArtifactTags project={p} artifact={art} canEdit={canEdit && !art.deleted} />
      </PageHeader>

      {art.deleted && (
        <div className="banner banner-warn" role="status">
          This artifact is in the trash.
          {canEdit && (
            <Button size="sm" onClick={() => restore.mutate()} busy={restore.isPending}>
              Restore
            </Button>
          )}
        </div>
      )}
      {pinned && (
        <div className="banner" role="status">
          You're viewing v{selected}, an older version.
          <Button size="sm" variant="ghost" onClick={() => update({ v: null })}>
            Go to latest (v{latest})
          </Button>
        </div>
      )}

      <Tabs
        label="Artifact views"
        value={tab}
        onChange={(t) => update({ tab: t })}
        tabs={[
          { id: "preview", label: "Preview", hidden: !art.previewable },
          { id: "source", label: "Source" },
          { id: "history", label: `History (${list.length})` },
          { id: "diff", label: "Compare" },
          { id: "comments", label: comments.data?.length ? `Comments (${comments.data.length})` : "Comments" },
        ]}
      />

      <div className="tab-panel">
        {!version ? (
          versions.isPending ? (
            <Spinner />
          ) : (
            <Empty title={`Version ${selected} does not exist`}>
              <Button onClick={() => update({ v: null })}>Go to latest</Button>
            </Empty>
          )
        ) : tab === "preview" && art.previewable ? (
          <PreviewFrame project={p} slug={a} version={selected} type={art.type} title={art.title} />
        ) : tab === "history" ? (
          versions.isError ? (
            <ErrorBox error={versions.error} />
          ) : (
            <HistoryTab
              versions={list}
              selected={selected}
              onView={(v) => update({ v: v === latest ? null : v, tab: null })}
              onCompare={(from, to) => update({ tab: "diff", from, to })}
            />
          )
        ) : tab === "comments" ? (
          <Comments
            project={p}
            slug={a}
            version={selected}
            canComment={!me?.readOnly && !art.deleted && !project.data?.archived}
            onViewVersion={(v) => update({ v: v === latest ? null : v, tab: null })}
          />
        ) : tab === "diff" ? (
          <DiffTab project={p} slug={a} versions={list} from={diffFrom} to={diffTo} setRange={(from, to) => update({ from, to })} />
        ) : (
          <SourceTab project={p} artifact={art} version={version} />
        )}
      </div>

      {canEdit && !art.deleted && (
        <div className="page-footer-actions">
          <Button variant="ghost" className="danger-text" onClick={() => setDialog("delete")}>
            Move to trash
          </Button>
        </div>
      )}

      <SaveArtifactDialog open={dialog === "version"} onClose={() => setDialog(null)} project={p} existing={{ slug: art.slug, title: art.title, type: art.type }} />
      {dialog === "share" && <ShareDialog open onClose={() => setDialog(null)} project={p} slug={a} selected={selected} latest={latest} />}
      {dialog === "edit" && <EditDetailsDialog open onClose={() => setDialog(null)} project={p} artifact={art} />}
      <ConfirmDialog
        open={dialog === "delete"}
        onClose={() => setDialog(null)}
        onConfirm={() => del.mutate()}
        title="Move to trash?"
        confirmLabel="Move to trash"
        busy={del.isPending}
        error={del.error}
      >
        <p>
          <strong>{art.title}</strong> and its {list.length} version{list.length === 1 ? "" : "s"} will be hidden from search. Editors can restore it from the
          project's Trash.
        </p>
      </ConfirmDialog>
    </div>
  );
}
