import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { api, DOCUMENT_TYPES, paths, uploadFile, type DocumentType, type SaveBody, type SavedDocument } from "../api";
import { bytes, TYPE_LABELS } from "../format";
import { invalidateDocuments } from "../queries";
import { TagInput } from "./TagInput";
import { Button, Dialog, ErrorBox, Field, Tabs } from "./ui";

function ContentInput({
  source,
  setSource,
  pasted,
  setPasted,
  file,
  setFile,
  progress,
}: {
  source: "paste" | "upload";
  setSource: (s: "paste" | "upload") => void;
  pasted: string;
  setPasted: (s: string) => void;
  file: File | null;
  setFile: (f: File | null) => void;
  progress: number | null;
}) {
  return (
    <div className="field">
      <span className="label">Content</span>
      <Tabs
        label="Content source"
        value={source}
        onChange={setSource}
        tabs={[
          { id: "upload", label: "Upload a file" },
          { id: "paste", label: "Paste text" },
        ]}
      />
      {source === "paste" ? (
        <textarea
          className="input code-input"
          rows={12}
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
          placeholder="Paste text, Markdown, HTML or code"
          aria-label="Document content"
          spellCheck={false}
        />
      ) : (
        <div className="file-drop">
          <input
            type="file"
            aria-label="Document file"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          {file && (
            <p className="hint">
              {file.name} · {bytes(file.size)}
            </p>
          )}
          {progress !== null && (
            <progress className="upload-progress" value={progress} max={1} aria-label="Upload progress">
              {Math.round(progress * 100)}%
            </progress>
          )}
          <p className="hint">PDFs, Office files, images, audio and video become searchable once their text is read.</p>
        </div>
      )}
    </div>
  );
}

/**
 * Creates a document in a project, or (with `existing`) uploads a new version of one.
 */
export function SaveDocumentDialog({
  open,
  onClose,
  project,
  existing,
}: {
  open: boolean;
  onClose: () => void;
  project: string;
  existing?: { slug: string; title: string; type: DocumentType };
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [type, setType] = useState<DocumentType | "">("");
  const [tags, setTags] = useState<string[]>([]);
  const [description, setDescription] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [message, setMessage] = useState("");
  const [source, setSource] = useState<"paste" | "upload">("upload");
  const [pasted, setPasted] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reset = () => {
    setTitle("");
    setSlug("");
    setType("");
    setTags([]);
    setDescription("");
    setSourceUrl("");
    setMessage("");
    setPasted("");
    setFile(null);
    setProgress(null);
    setNotice(null);
    save.reset();
  };

  const save = useMutation({
    mutationFn: async (body: SaveBody) => {
      // Files stream to the server first; the save then names the upload.
      if (source === "upload" && file) {
        setProgress(0);
        try {
          body.upload = (await uploadFile(file, setProgress)).upload;
        } finally {
          setProgress(null);
        }
      }
      return existing
        ? api.put<{ document: SavedDocument }>(paths.document(project, existing.slug), body)
        : api.post<{ document: SavedDocument }>(`${paths.project(project)}/documents`, body);
    },
    onSuccess: ({ document: saved }) => {
      invalidateDocuments(qc);
      if (saved.unchanged) {
        setNotice(`This content is identical to v${saved.latestVersion}, so no new version was recorded.`);
        return;
      }
      reset();
      onClose();
      navigate(`/p/${project}/d/${saved.slug}`);
    },
  });

  const hasContent = source === "paste" ? pasted !== "" : file !== null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!hasContent) return;
    setNotice(null);
    const body: SaveBody =
      source === "upload" && file
        ? { filename: file.name, ...(file.type ? { mimeType: file.type } : {}) }
        : { content: pasted, encoding: "utf8" };
    if (existing) {
      if (message.trim()) body.message = message.trim();
    } else {
      if (title.trim()) body.title = title.trim();
      if (slug.trim()) body.slug = slug.trim();
      if (type) body.type = type;
      if (tags.length) body.tags = tags;
      if (description.trim()) body.description = description.trim();
      if (sourceUrl.trim()) body.sourceUrl = sourceUrl.trim();
    }
    save.mutate(body);
  };

  const close = () => {
    reset();
    onClose();
  };

  const needsTitle = !existing && !title.trim() && !(source === "upload" && file);

  return (
    <Dialog
      open={open}
      onClose={close}
      title={existing ? `New version of ${existing.title}` : "New document"}
      wide
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form="save-document" busy={save.isPending} disabled={!hasContent || needsTitle}>
            {existing ? "Save version" : "Create document"}
          </Button>
        </>
      }
    >
      <form id="save-document" onSubmit={submit} className="form">
        {!existing && (
          <>
            <div className="form-row">
              <Field label="Title">
                {(id) => (
                  <input id={id} className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Q3 board deck" autoFocus />
                )}
              </Field>
              <Field label="Type">
                {(id) => (
                  <select id={id} className="input" value={type} onChange={(e) => setType(e.target.value as DocumentType | "")}>
                    <option value="">Auto-detect</option>
                    {DOCUMENT_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {TYPE_LABELS[t]}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
            <Field label="Slug" hint="Used in references like project/slug@v2. Made from the title if left blank; it can't be changed later.">
              {(id) => (
                <input id={id} className="input" value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} placeholder="q3-board-deck" pattern="[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?" />
              )}
            </Field>
            <Field label="Tags">{(id) => <TagInput id={id} value={tags} onChange={setTags} />}</Field>
          </>
        )}
        <ContentInput source={source} setSource={setSource} pasted={pasted} setPasted={setPasted} file={file} setFile={setFile} progress={progress} />
        {existing ? (
          <Field label="What changed" hint="Optional note shown in the version history.">
            {(id) => <input id={id} className="input" value={message} onChange={(e) => setMessage(e.target.value)} />}
          </Field>
        ) : (
          <>
            <Field label="Description">
              {(id) => <textarea id={id} className="input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />}
            </Field>
            <Field label="Source link" hint="Where it came from, such as a chat, a shared drive or a web page.">
              {(id) => (
                <input id={id} type="url" className="input" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://…" />
              )}
            </Field>
          </>
        )}
        {notice && <p className="notice">{notice}</p>}
        <ErrorBox error={save.error} />
      </form>
    </Dialog>
  );
}
