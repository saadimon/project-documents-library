import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Link } from "react-router";
import { api, paths, uploadFile, type EngineChoice, type SaveBody, type SavedDocument } from "../api";
import { useFileDrop } from "../fileDrop";
import { bytes, pluralize } from "../format";
import { invalidateDocuments, useMe } from "../queries";
import { TagInput } from "./TagInput";
import { Button, Dialog, Field } from "./ui";

interface Row {
  id: number;
  file: File;
  state: "waiting" | "uploading" | "saved" | "failed";
  progress: number;
  error?: string;
  saved?: { slug: string; title: string };
}

/**
 * Adds several files to a project at once, each as its own document named after its file.
 * They go up one at a time, so one that fails doesn't stop the rest and can be tried again.
 * Mount it with the files already chosen; more can be dropped or picked while it is open.
 */
export function UploadFilesDialog({ files, onClose, project }: { files: File[]; onClose: () => void; project: string }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const nextId = useRef(0);
  const toRows = (list: File[]): Row[] => list.map((file) => ({ id: nextId.current++, file, state: "waiting", progress: 0 }));
  const [rows, setRows] = useState<Row[]>(() => toRows(files));
  const [tags, setTags] = useState<string[]>([]);
  const [running, setRunning] = useState<"save" | "draft" | null>(null);
  const stop = useRef(false);
  const inputId = useId();

  // Who can fill in drafts, in the order the one-file form offers them.
  const engines = me?.engines;
  const fillers: { id: EngineChoice; label: string }[] = [
    ...(engines?.claude ? [{ id: "claude", label: `Claude (${engines.claude.model})` }] : []),
    ...(engines?.others ?? []).map((o) => ({ id: o.id, label: `${o.name} (${o.model})` })),
    ...(engines?.local ? [{ id: "local", label: "the local model" }] : []),
  ];
  const [picked, setPicked] = useState<EngineChoice | null>(null);
  const filler = fillers.find((f) => f.id === picked) ?? fillers[0];

  const add = (more: File[]) =>
    setRows((now) => {
      const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
      return [...now, ...toRows(more.filter((f) => !now.some((r) => same(r.file, f))))];
    });
  const dragging = useFileDrop(!running, add);
  const update = (id: number, patch: Partial<Row>) => setRows((now) => now.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const left = rows.filter((r) => r.state === "waiting" || r.state === "failed");

  const run = async (draft: boolean) => {
    setRunning(draft ? "draft" : "save");
    stop.current = false;
    let failed = 0;
    for (const row of left) {
      if (stop.current) break;
      update(row.id, { state: "uploading", progress: 0 });
      try {
        const { upload } = await uploadFile(row.file, (progress) => update(row.id, { progress }));
        const body: SaveBody = {
          upload,
          filename: row.file.name,
          ...(row.file.type ? { mimeType: row.file.type } : {}),
          ...(tags.length ? { tags } : {}),
          ...(draft && filler ? { draft: true, autofill: filler.id } : {}),
        };
        const { document } = await api.post<{ document: SavedDocument }>(`${paths.project(project)}/documents`, body);
        update(row.id, { state: "saved", saved: { slug: document.slug, title: document.title } });
      } catch (err) {
        failed++;
        update(row.id, { state: "failed", error: err instanceof Error ? err.message : String(err) });
      }
    }
    invalidateDocuments(qc);
    if (draft) void qc.invalidateQueries({ queryKey: ["activity"] }); // the fill-in is followed in notifications
    setRunning(null);
    if (!failed && !stop.current) onClose();
  };

  // Closing mid-run lets the file on its way finish and leaves the rest unsent.
  const close = () => {
    stop.current = true;
    onClose();
  };

  const saved = rows.filter((r) => r.state === "saved").length;

  return (
    <Dialog
      open
      onClose={close}
      title={`Add ${pluralize(rows.length, "document")}`}
      wide
      footer={
        <>
          {running ? <Button onClick={() => (stop.current = true)}>Stop after this file</Button> : <Button onClick={close}>{saved ? "Close" : "Cancel"}</Button>}
          {filler && (
            <Button
              onClick={() => run(true)}
              busy={running === "draft"}
              disabled={!left.length || running !== null}
              title={`Save them now as drafts only you can see; ${filler.label} fills in each title, description, tags and summary while you do other things`}
            >
              Save as drafts and fill in
            </Button>
          )}
          <Button variant="primary" onClick={() => run(false)} busy={running === "save"} disabled={!left.length || running !== null}>
            Add {pluralize(left.length, "document")}
          </Button>
        </>
      }
    >
      <div className="form">
        <ul className={dragging ? "upload-rows file-drop-over" : "upload-rows"} aria-label="Files to add">
          {rows.map((r) => (
            <li key={r.id} className="upload-row">
              <div className="upload-row-name">
                {r.saved ? <Link to={`/p/${project}/d/${r.saved.slug}`}>{r.saved.title}</Link> : <span>{r.file.name}</span>}
                <span className="muted small"> · {bytes(r.file.size)}</span>
              </div>
              <div className="upload-row-state small" role="status">
                {r.state === "waiting" && <span className="muted">Waiting</span>}
                {r.state === "uploading" && (
                  <progress className="upload-progress" value={r.progress} max={1} aria-label={`Uploading ${r.file.name}`}>
                    {Math.round(r.progress * 100)}%
                  </progress>
                )}
                {r.state === "saved" && <span>Added</span>}
                {r.state === "failed" && <span className="upload-row-error">Not added: {r.error}</span>}
              </div>
              {(r.state === "waiting" || r.state === "failed") && !running && (
                <Button size="sm" onClick={() => setRows((now) => now.filter((x) => x.id !== r.id))} aria-label={`Remove ${r.file.name}`}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
        <div className="field">
          <label className="label" htmlFor={inputId}>
            Add more files
          </label>
          <input
            id={inputId}
            type="file"
            multiple
            disabled={running !== null}
            onChange={(e) => {
              add([...(e.target.files ?? [])]);
              e.target.value = ""; // so the same file can be picked again after it is removed
            }}
          />
          <p className="hint">Or drop them anywhere in this window. Each file becomes its own document, named after the file; rename them afterwards.</p>
        </div>
        <Field label="Tags" hint="Put on every document added here.">
          {(id) => <TagInput id={id} value={tags} onChange={setTags} disabled={running !== null} />}
        </Field>
        {fillers.length > 1 && (
          <Field label="Fill in drafts with">
            {(id) => (
              <select id={id} className="input" value={filler?.id ?? ""} onChange={(e) => setPicked(e.target.value)} disabled={running !== null}>
                {fillers.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}
