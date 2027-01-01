import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { api, DOCUMENT_TYPES, paths, uploadFile, type DocumentType, type SaveBody, type SavedDocument, type Suggestion } from "../api";
import { readsQuickly, useAutofill } from "../autofill";
import { useFileDrop } from "../fileDrop";
import { bytes, TYPE_LABELS } from "../format";
import { invalidateDocuments, useMe } from "../queries";
import { TagInput } from "./TagInput";
import { Button, Dialog, ErrorBox, Field, Tabs } from "./ui";

function ContentInput({
  source,
  setSource,
  pasted,
  setPasted,
  file,
  setFiles,
  several,
  dragging,
  progress,
}: {
  source: "paste" | "upload";
  setSource: (s: "paste" | "upload") => void;
  pasted: string;
  setPasted: (s: string) => void;
  file: File | null;
  setFiles: (files: File[]) => void;
  /** Whether picking more than one file is offered. */
  several: boolean;
  /** Files are being dragged over the window. */
  dragging: boolean;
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
        <div className={dragging ? "file-drop file-drop-over" : "file-drop"}>
          <input type="file" aria-label={several ? "Document files" : "Document file"} multiple={several} onChange={(e) => setFiles([...(e.target.files ?? [])])} />
          <p className="hint">{several ? "Or drop files anywhere in this window. Several files each become their own document." : "Or drop a file anywhere in this window."}</p>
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
  initialFile,
  onSeveral,
}: {
  open: boolean;
  onClose: () => void;
  project: string;
  existing?: { slug: string; title: string; type: DocumentType };
  /** A file to start with, such as one dropped on the page. */
  initialFile?: File | undefined;
  /** Called with the files when more than one is picked or dropped: each is its own document, so they need another form. */
  onSeveral?: (files: File[]) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useMe();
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
  // A picked file starts uploading at once, so the form can be filled in from it while
  // the person types; the save then reuses the same upload.
  const pending = useRef<{ file: File; upload: Promise<{ upload: string }> } | null>(null);

  // Fill in only what the person left empty.
  const apply = useCallback((s: Suggestion) => {
    setTitle((t) => (t.trim() ? t : s.title));
    setDescription((d) => (d.trim() ? d : s.description));
    setTags((t) => (t.length ? t : s.tags));
  }, []);
  const autofill = useAutofill(existing ? undefined : me?.engines, apply);

  const startUpload = (f: File) => {
    setProgress(0);
    const upload = uploadFile(f, setProgress).finally(() => {
      if (pending.current?.file === f) setProgress(null);
    });
    pending.current = { file: f, upload };
    upload.catch(() => {}); // reported when the person saves or fills in
    return upload;
  };

  const fillFromFile = async (f: File) => {
    const upload = pending.current?.file === f ? pending.current.upload : startUpload(f);
    const { upload: id } = await upload;
    if (pending.current?.file === f) await autofill.start({ upload: id, filename: f.name, ...(f.type ? { mimeType: f.type } : {}), project });
  };

  const pickFile = (f: File | null) => {
    setFile(f);
    pending.current = null;
    autofill.reset();
    if (!f) return setProgress(null);
    startUpload(f);
    if (autofill.engine && readsQuickly(f)) fillFromFile(f).catch(() => {});
  };

  const fill = () => {
    if (source === "paste") void autofill.start({ content: pasted.slice(0, 200_000), project });
    else if (file) fillFromFile(file).catch(() => {});
  };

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
    pending.current = null;
    autofill.reset();
    save.reset();
  };

  const save = useMutation({
    mutationFn: async ({ body }: { body: SaveBody; draft: boolean }) => {
      // Files stream to the server first; the save then names the upload.
      if (source === "upload" && file) {
        const upload = pending.current?.file === file ? pending.current.upload : startUpload(file);
        body.upload = (await upload).upload;
      }
      return existing
        ? api.put<{ document: SavedDocument }>(paths.document(project, existing.slug), body)
        : api.post<{ document: SavedDocument }>(`${paths.project(project)}/documents`, body);
    },
    onSuccess: ({ document: saved }, { draft }) => {
      invalidateDocuments(qc);
      if (draft) {
        // The model carries on in the background; the person follows it in their notifications.
        void qc.invalidateQueries({ queryKey: ["activity"] });
        reset();
        onClose();
        return;
      }
      if (saved.unchanged) {
        setNotice(`This content is identical to v${saved.latestVersion}, so no new version was recorded.`);
        return;
      }
      reset();
      onClose();
      navigate(`/p/${project}/d/${saved.slug}`);
    },
  });

  const pickFiles = (files: File[]) => {
    if (files.length > 1) {
      if (!onSeveral || existing) return setNotice("A new version is one file. Pick or drop just the one.");
      reset();
      return onSeveral(files);
    }
    setNotice(null);
    setSource("upload");
    pickFile(files[0] ?? null);
  };
  const dragging = useFileDrop(open && !save.isPending, pickFiles);
  useEffect(() => {
    if (open && initialFile) pickFiles([initialFile]);
    // Only when the dialog is opened with a file: pickFiles changes on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFile]);

  const hasContent = source === "paste" ? pasted !== "" : file !== null;

  const submit = (e: FormEvent | null, draft = false) => {
    e?.preventDefault();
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
      if (draft && autofill.engine) {
        body.draft = true;
        body.autofill = autofill.engine;
        if (autofill.model) body.autofillModel = autofill.model;
        if (!body.title && source === "paste") body.title = "Untitled draft";
      }
    }
    save.mutate({ body, draft });
  };

  const close = () => {
    reset();
    onClose();
  };

  // Who fills in the form: Claude on the default model or one from the person's run menu, another provider, or the local model.
  const claude = me?.claude.configured ? me.claude : null;
  const fillers = [
    ...(autofill.available.includes("claude") && claude
      ? [claude.model, ...claude.menuModels.filter((id) => id !== claude.model)].map((id) => ({
          value: id === claude.model ? "claude" : `claude:${id}`,
          label: `with Claude (${id})`,
        }))
      : []),
    ...(me?.engines.others ?? []).map((o) => ({ value: o.id, label: `with ${o.name} (${o.model})` })),
    ...(autofill.available.includes("local") ? [{ value: "local", label: "with the local model" }] : []),
  ];
  const pickFiller = (value: string) => {
    autofill.setEngine(value.startsWith("claude:") ? "claude" : value);
    autofill.setModel(value.startsWith("claude:") ? value.slice("claude:".length) : null);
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
          {!existing && autofill.available.length > 0 && (
            <Button
              onClick={() => submit(null, true)}
              busy={save.isPending && save.variables?.draft}
              disabled={!hasContent || save.isPending}
              title="Save it now as a draft only you can see; the details and summary are filled in while you do other things"
            >
              Save as draft and fill in
            </Button>
          )}
          <Button variant="primary" type="submit" form="save-document" busy={save.isPending && !save.variables?.draft} disabled={!hasContent || needsTitle || save.isPending}>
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
        <ContentInput source={source} setSource={setSource} pasted={pasted} setPasted={setPasted} file={file} setFiles={pickFiles} several={!existing && !!onSeveral} dragging={dragging} progress={progress} />
        {autofill.available.length > 0 && (
          <div className="autofill">
            <Button size="sm" onClick={fill} busy={autofill.running} disabled={source === "paste" ? !pasted.trim() : !file}>
              Fill in from {source === "paste" ? "text" : "file"}
            </Button>
            {fillers.length > 1 && (
              <select
                className="input input-sm"
                aria-label="Model"
                value={autofill.model ? `claude:${autofill.model}` : (autofill.engine ?? "")}
                onChange={(e) => pickFiller(e.target.value)}
                disabled={autofill.running}
              >
                {fillers.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
            )}
            <span className="muted small" role="status">
              {autofill.running
                ? `${autofill.step ?? "Starting"}…${autofill.engine === "local" ? " The local model can take a minute or two." : ""}`
                : autofill.done
                  ? `Filled in by ${autofill.done.model}. Check it before saving.`
                  : autofill.error
                    ? `Couldn't fill in the form: ${autofill.error.message}`
                    : "Suggests a title, description and tags from the content. PDFs and text documents are read as soon as you pick them."}
            </span>
          </div>
        )}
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
