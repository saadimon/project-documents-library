import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  api,
  ApiError,
  DOCUMENT_TYPES,
  isTextual,
  paths,
  type DocumentDetail,
  type DocumentType,
  type Version,
} from "../api";
import { DiffView } from "../components/DiffView";
import { SaveDocumentDialog } from "../components/SaveDocumentDialog";
import { SourceView } from "../components/SourceView";
import { TagInput } from "../components/TagInput";
import {
  Badge,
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
import { invalidateDocuments, useDocument, useDocumentText, useComments, useContent, useMe, usePreviewLink, useProject, useTasks, useVersions } from "../queries";
import { Comments } from "../components/Comments";
import { ShareDialog } from "../components/ShareDialog";
import { WatchButton } from "../components/WatchButton";
import { SummaryCard } from "../components/SummaryCard";
import { Ask } from "../components/Ask";
import { GenerateTasksButton, Tasks } from "../components/Tasks";

type Tab = "preview" | "source" | "ask" | "tasks" | "history" | "diff" | "comments";

const PREVIEW_NOTES: Partial<Record<DocumentType, string>> = {
  react: "Rendered in a sandbox with React 19 and Tailwind loaded from public CDNs (esm.sh, unpkg, jsDelivr).",
  mermaid: "Rendered in a sandbox with Mermaid from jsDelivr.",
  html: "Runs in a sandbox on a separate origin: it can't see your session or this app's data.",
  pdf: "Drawn by PDF.js from jsDelivr, in a sandbox on a separate origin.",
  word: "Converted by mammoth from jsDelivr. Layout is simplified; download the file for the original.",
  spreadsheet: "Read by SheetJS, showing up to 1,000 rows per sheet.",
};

const TEXT_SOURCES: Record<string, string> = {
  pdf: "Text from the PDF",
  ocr: "Text recognized by OCR",
  office: "Text from the document",
  transcript: "Transcript",
};

const KIND_NAMES: Record<string, string> = {
  pdf: "PDFs",
  office: "Office files",
  ocr: "images",
  transcript: "audio and video",
};

/** For binary files: the text found in them, which is also what search sees. */
function TextPanel({ project, doc, version }: { project: string; doc: DocumentDetail; version: Version }) {
  const text = useDocumentText(project, doc.slug, version.version, true);
  const header = (label: string, copy?: string) => (
    <div className="source-toolbar">
      <span className="muted small">
        {label} · {version.filename ?? version.mimeType} · {bytes(version.size)}
      </span>
      <div className="preview-actions">
        {copy && <CopyButton text={copy} label="Copy text" />}
        <DownloadLink project={project} doc={doc} version={version} small />
      </div>
    </div>
  );
  if (text.isPending) return <Spinner label="Loading text" />;
  if (text.isError) return <ErrorBox error={text.error} />;
  const t = text.data;
  if (t.state === "done") {
    return (
      <div className="source">
        {header(TEXT_SOURCES[t.method] ?? "Text", t.text)}
        {t.text.trim() ? <pre className="code-view extracted-text">{t.text}</pre> : <Empty title="No text found">Nothing readable was found in this file.</Empty>}
      </div>
    );
  }
  const states = {
    pending: ["Reading the text…", "It will be searchable when this finishes. Recordings take about as long as they last, or longer."],
    unavailable: ["Text not available", `This server isn't set up to read ${KIND_NAMES[t.state === "unavailable" ? t.kind : ""] ?? "this kind of file"}. An admin can see what's missing under Admin → System.`],
    failed: ["Couldn't read the text", t.state === "failed" ? t.error : ""],
    none: ["No text in this file", "Download it to open it in another app."],
    text: ["", ""],
  } as const;
  const [title, body] = states[t.state];
  return (
    <div className="source">
      {header(t.state === "pending" ? "Reading text" : "Binary file")}
      <Empty title={title}>
        {t.state === "pending" && <Spinner label="Reading text" />}
        <p>{body}</p>
      </Empty>
    </div>
  );
}

function PreviewFrame({ project, slug, version, type, title }: { project: string; slug: string; version: number; type: DocumentType; title: string }) {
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

function SourceTab({ project, doc, version }: { project: string; doc: DocumentDetail; version: Version }) {
  const textual = isTextual(version.mimeType);
  const content = useContent(project, doc.slug, version.version, textual);
  if (!textual) return <TextPanel project={project} doc={doc} version={version} />;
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
      <SourceView text={content.data} type={doc.type} />
    </div>
  );
}

function DownloadLink({ project, doc, version, small }: { project: string; doc: DocumentDetail; version: Version; small?: boolean }) {
  return (
    <a className={small ? "btn btn-ghost btn-sm" : "btn btn-secondary"} href={paths.content(project, doc.slug, version.version)} download={version.filename ?? doc.slug}>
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

function EditDetailsDialog({ open, onClose, project, doc }: { open: boolean; onClose: () => void; project: string; doc: DocumentDetail }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(doc.title);
  const [type, setType] = useState<DocumentType>(doc.type);
  const [description, setDescription] = useState(doc.description);
  const [sourceUrl, setSourceUrl] = useState(doc.sourceUrl ?? "");
  const save = useMutation({
    mutationFn: () =>
      api.patch(paths.document(project, doc.slug), {
        title,
        type,
        description,
        sourceUrl: sourceUrl.trim() || null,
      }),
    onSuccess: () => {
      invalidateDocuments(qc);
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
          <Button variant="primary" type="submit" form="edit-document" busy={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form id="edit-document" className="form" onSubmit={submit}>
        <Field label="Title">{(id) => <input id={id} className="input" value={title} onChange={(e) => setTitle(e.target.value)} required />}</Field>
        <Field label="Type" hint="Changes how it previews. The stored content is not modified.">
          {(id) => (
            <select id={id} className="input" value={type} onChange={(e) => setType(e.target.value as DocumentType)}>
              {DOCUMENT_TYPES.map((t) => (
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
          {(id) => <input id={id} className="input" type="url" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://…" />}
        </Field>
        <ErrorBox error={save.error} />
      </form>
    </Dialog>
  );
}

function DocumentTags({ project, doc, canEdit }: { project: string; doc: DocumentDetail; canEdit: boolean }) {
  const qc = useQueryClient();
  const setTags = useMutation({
    mutationFn: (tags: string[]) => api.put(`${paths.document(project, doc.slug)}/tags`, { tags }),
    onSuccess: () => invalidateDocuments(qc),
  });
  if (!canEdit) {
    return doc.tags.length ? (
      <div className="tag-list">
        {doc.tags.map((t) => (
          <TagChip key={t} tag={t} to={`/search?tag=${encodeURIComponent(t)}`} />
        ))}
      </div>
    ) : null;
  }
  return (
    <div className="document-tags">
      <TagInput value={setTags.isPending ? (setTags.variables ?? doc.tags) : doc.tags} onChange={(tags) => setTags.mutate(tags)} />
      <ErrorBox error={setTags.error} />
    </div>
  );
}

export function DocumentPage() {
  const { project: p = "", document: a = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const project = useProject(p);
  const query = useDocument(p, a);
  const versions = useVersions(p, a);
  const [dialog, setDialog] = useState<"version" | "edit" | "delete" | "share" | null>(null);
  const comments = useComments(p, a);
  const tasks = useTasks(p, a);

  const del = useMutation({
    mutationFn: () => api.delete(paths.document(p, a)),
    onSuccess: () => {
      invalidateDocuments(qc);
      navigate(`/p/${p}`);
    },
  });
  const restore = useMutation({
    mutationFn: () => api.post(`${paths.document(p, a)}/restore`),
    onSuccess: () => invalidateDocuments(qc),
  });
  const publish = useMutation({
    mutationFn: () => api.patch(paths.document(p, a), { draft: false }),
    onSuccess: () => invalidateDocuments(qc),
  });

  if (query.isPending) return <Spinner />;
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.status === 404) {
      return (
        <Empty title="Document not found">
          <p>It may have been deleted, or you may not have access.</p>
          <Link to={`/p/${p}`}>Back to the project</Link>
        </Empty>
      );
    }
    return <ErrorBox error={query.error} />;
  }

  const doc = query.data;
  const latest = doc.latestVersion;
  const vParam = Number(params.get("v"));
  const selected = Number.isInteger(vParam) && vParam > 0 ? vParam : latest;
  const list = versions.data ?? [doc.latest];
  const version = list.find((v) => v.version === selected);
  const tab = (params.get("tab") as Tab | null) ?? (doc.previewable ? "preview" : "source");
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

  const openTasks = tasks.data?.tasks.filter((t) => t.status === "todo" || t.status === "doing").length;
  const diffFrom = Number(params.get("from")) || Math.max(1, selected - 1);
  const diffTo = Number(params.get("to")) || selected;

  return (
    <div className="page">
      <PageHeader
        title={
          <>
            {doc.title} <TypeBadge type={doc.type} />
            {doc.draft && <Badge tone="warn">Draft</Badge>}
          </>
        }
        crumbs={[
          { label: "Projects", to: "/" },
          { label: project.data?.name ?? p, to: `/p/${p}` },
        ]}
        actions={
          <>
            {version && <DownloadLink project={p} doc={doc} version={version} />}
            {!me?.readOnly && !doc.deleted && <WatchButton project={p} document={a} />}
            {canEdit && !doc.deleted && (
              <>
                <GenerateTasksButton project={p} slug={a} engines={me?.engines} busy={!!tasks.data?.running} onStarted={() => update({ tab: "tasks" })} />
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
          <code className="ref">{pinned ? `${doc.ref}@v${selected}` : doc.ref}</code>
          <CopyButton text={pinned ? `${doc.ref}@v${selected}` : doc.ref} label="Copy reference" />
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
            Created by {doc.createdBy.name} <Time iso={doc.createdAt} /> · updated <Time iso={doc.updatedAt} />
          </span>
          {doc.sourceUrl && (
            <a href={doc.sourceUrl} target="_blank" rel="noopener noreferrer">
              Source chat
            </a>
          )}
        </div>
        {doc.description && <p className="lede">{doc.description}</p>}
        <DocumentTags project={p} doc={doc} canEdit={canEdit && !doc.deleted} />
      </PageHeader>

      {doc.deleted && (
        <div className="banner banner-warn" role="status">
          This document is in the trash.
          {canEdit && (
            <Button size="sm" onClick={() => restore.mutate()} busy={restore.isPending}>
              Restore
            </Button>
          )}
        </div>
      )}
      {doc.draft && !doc.deleted && (
        <div className="banner banner-warn" role="status">
          This is a draft, and only you and admins can see it. Check its title, description, tags and summary, then publish it for everyone in the project.
          {canEdit && (
            <Button size="sm" variant="primary" onClick={() => publish.mutate()} busy={publish.isPending}>
              Publish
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

      {version && !doc.deleted && <SummaryCard project={p} doc={doc} version={version} canEdit={canEdit} engines={me?.engines} />}

      <Tabs
        label="Document views"
        value={tab}
        onChange={(t) => update({ tab: t })}
        tabs={[
          { id: "preview", label: "Preview", hidden: !doc.previewable },
          { id: "source", label: version && !isTextual(version.mimeType) ? "Text" : "Source" },
          { id: "ask", label: "Ask", hidden: !!me?.readOnly || doc.deleted },
          { id: "tasks", label: openTasks ? `Tasks (${openTasks})` : "Tasks" },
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
        ) : tab === "preview" && doc.previewable ? (
          <PreviewFrame project={p} slug={a} version={selected} type={doc.type} title={doc.title} />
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
        ) : tab === "ask" ? (
          <Ask project={p} document={a} version={selected} engines={me?.engines} />
        ) : tab === "tasks" ? (
          <Tasks project={p} document={doc} canEdit={canEdit && !doc.deleted} engines={me?.engines} />
        ) : tab === "comments" ? (
          <Comments
            project={p}
            slug={a}
            version={selected}
            canComment={!me?.readOnly && !doc.deleted && !project.data?.archived}
            onViewVersion={(v) => update({ v: v === latest ? null : v, tab: null })}
          />
        ) : tab === "diff" ? (
          <DiffTab project={p} slug={a} versions={list} from={diffFrom} to={diffTo} setRange={(from, to) => update({ from, to })} />
        ) : (
          <SourceTab project={p} doc={doc} version={version} />
        )}
      </div>

      {canEdit && !doc.deleted && (
        <div className="page-footer-actions">
          <Button variant="ghost" className="danger-text" onClick={() => setDialog("delete")}>
            Move to trash
          </Button>
        </div>
      )}

      <SaveDocumentDialog open={dialog === "version"} onClose={() => setDialog(null)} project={p} existing={{ slug: doc.slug, title: doc.title, type: doc.type }} />
      {dialog === "share" && <ShareDialog open onClose={() => setDialog(null)} project={p} slug={a} selected={selected} latest={latest} />}
      {dialog === "edit" && <EditDetailsDialog open onClose={() => setDialog(null)} project={p} doc={doc} />}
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
          <strong>{doc.title}</strong> and its {list.length} version{list.length === 1 ? "" : "s"} will be hidden from search. Editors can restore it from the
          project's Trash.
        </p>
      </ConfirmDialog>
    </div>
  );
}
