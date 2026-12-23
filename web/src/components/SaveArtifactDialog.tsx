import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { api, ARTIFACT_TYPES, paths, type ArtifactType, type SaveBody, type SavedArtifact } from "../api";
import { TYPE_LABELS } from "../format";
import { invalidateArtifacts } from "../queries";
import { TagInput } from "./TagInput";
import { Button, Dialog, ErrorBox, Field, Tabs } from "./ui";

const TEXT_EXTENSIONS = /\.(html?|jsx|tsx|ts|js|mjs|md|markdown|svg|mmd|mermaid|json|csv|txt|css|py|rb|go|rs|java|kt|swift|sh|sql|ya?ml|toml|xml)$/i;

interface Loaded {
  content: string;
  encoding: "utf8" | "base64";
  filename: string;
  mimeType?: string;
  size: number;
}

async function readFile(file: File): Promise<Loaded> {
  const textual = file.type.startsWith("text/") || file.type === "application/json" || TEXT_EXTENSIONS.test(file.name);
  const base = { filename: file.name, size: file.size, ...(file.type ? { mimeType: file.type } : {}) };
  if (textual) return { ...base, content: await file.text(), encoding: "utf8" };
  const buf = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { ...base, content: btoa(binary), encoding: "base64" };
}

function ContentInput({
  source,
  setSource,
  pasted,
  setPasted,
  file,
  setFile,
}: {
  source: "paste" | "upload";
  setSource: (s: "paste" | "upload") => void;
  pasted: string;
  setPasted: (s: string) => void;
  file: Loaded | null;
  setFile: (f: Loaded | null) => void;
}) {
  const [readError, setReadError] = useState<string | null>(null);
  return (
    <div className="field">
      <span className="label">Content</span>
      <Tabs
        label="Content source"
        value={source}
        onChange={setSource}
        tabs={[
          { id: "paste", label: "Paste" },
          { id: "upload", label: "Upload a file" },
        ]}
      />
      {source === "paste" ? (
        <textarea
          className="input code-input"
          rows={12}
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
          placeholder="Paste the artifact's code or text"
          aria-label="Artifact content"
          spellCheck={false}
        />
      ) : (
        <div className="file-drop">
          <input
            type="file"
            aria-label="Artifact file"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              setReadError(null);
              if (!f) return setFile(null);
              try {
                setFile(await readFile(f));
              } catch {
                setReadError("Could not read that file.");
              }
            }}
          />
          {file && (
            <p className="hint">
              {file.filename} · {file.encoding === "base64" ? "binary" : "text"} · {(file.size / 1024).toFixed(1)} KB
            </p>
          )}
          {readError && <p className="field-error">{readError}</p>}
        </div>
      )}
    </div>
  );
}

/**
 * Creates an artifact in a project, or (with `existing`) uploads a new version of one.
 */
export function SaveArtifactDialog({
  open,
  onClose,
  project,
  existing,
}: {
  open: boolean;
  onClose: () => void;
  project: string;
  existing?: { slug: string; title: string; type: ArtifactType };
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [type, setType] = useState<ArtifactType | "">("");
  const [tags, setTags] = useState<string[]>([]);
  const [description, setDescription] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [message, setMessage] = useState("");
  const [source, setSource] = useState<"paste" | "upload">("paste");
  const [pasted, setPasted] = useState("");
  const [file, setFile] = useState<Loaded | null>(null);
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
    setNotice(null);
    save.reset();
  };

  const save = useMutation({
    mutationFn: (body: SaveBody) =>
      existing
        ? api.put<{ artifact: SavedArtifact }>(paths.artifact(project, existing.slug), body)
        : api.post<{ artifact: SavedArtifact }>(`${paths.project(project)}/artifacts`, body),
    onSuccess: ({ artifact }) => {
      invalidateArtifacts(qc);
      if (artifact.unchanged) {
        setNotice(`This content is identical to v${artifact.latestVersion}, so no new version was recorded.`);
        return;
      }
      reset();
      onClose();
      navigate(`/p/${project}/a/${artifact.slug}`);
    },
  });

  const content = source === "paste" ? (pasted ? { content: pasted, encoding: "utf8" as const } : null) : file;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!content) return;
    setNotice(null);
    const body: SaveBody = {
      content: content.content,
      encoding: content.encoding,
      ...(source === "upload" && file ? { filename: file.filename, ...(file.mimeType ? { mimeType: file.mimeType } : {}) } : {}),
    };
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
      title={existing ? `New version of ${existing.title}` : "New artifact"}
      wide
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form="save-artifact" busy={save.isPending} disabled={!content || needsTitle}>
            {existing ? "Save version" : "Create artifact"}
          </Button>
        </>
      }
    >
      <form id="save-artifact" onSubmit={submit} className="form">
        {!existing && (
          <>
            <div className="form-row">
              <Field label="Title">
                {(id) => (
                  <input id={id} className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Pricing table" autoFocus />
                )}
              </Field>
              <Field label="Type">
                {(id) => (
                  <select id={id} className="input" value={type} onChange={(e) => setType(e.target.value as ArtifactType | "")}>
                    <option value="">Auto-detect</option>
                    {ARTIFACT_TYPES.map((t) => (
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
                <input id={id} className="input" value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} placeholder="pricing-table" pattern="[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?" />
              )}
            </Field>
            <Field label="Tags">{(id) => <TagInput id={id} value={tags} onChange={setTags} />}</Field>
          </>
        )}
        <ContentInput source={source} setSource={setSource} pasted={pasted} setPasted={setPasted} file={file} setFile={setFile} />
        {existing ? (
          <Field label="What changed" hint="Optional note shown in the version history.">
            {(id) => <input id={id} className="input" value={message} onChange={(e) => setMessage(e.target.value)} />}
          </Field>
        ) : (
          <>
            <Field label="Description">
              {(id) => <textarea id={id} className="input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />}
            </Field>
            <Field label="Source link" hint="The chat or session it came from.">
              {(id) => (
                <input id={id} type="url" className="input" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://claude.ai/chat/…" />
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
