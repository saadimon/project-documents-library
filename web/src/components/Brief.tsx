import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, paths, type EngineChoice, type Engines, type ProjectBrief } from "../api";
import { pluralize } from "../format";
import { useBrief } from "../queries";
import { EngineButtons } from "./EngineButtons";
import { Button, Dialog, Empty, ErrorBox, Field, Spinner, Time } from "./ui";

const HEADINGS = new Set(["about", "people", "terms", "documents"]);

/** The brief's text, with its four headings set as headings. Anything else is shown as written. */
function BriefText({ text }: { text: string }) {
  return (
    <div className="brief-text">
      {text.split(/\n{2,}|\n(?=(?:About|People|Terms|Documents):?\s*$)/m).map((block, i) => {
        const [first = "", ...rest] = block.trim().split("\n");
        const heading = HEADINGS.has(first.replace(/:$/, "").trim().toLowerCase());
        return (
          <div key={i}>
            {heading && <h3>{first.replace(/:$/, "")}</h3>}
            {(heading ? rest : [first, ...rest]).length > 0 && <p>{(heading ? rest : [first, ...rest]).join("\n")}</p>}
          </div>
        );
      })}
    </div>
  );
}

/**
 * A project's brief: what the project is, who is in it and what its documents are. A model
 * writes it from the documents' summaries; editors correct it. New documents' details and
 * tasks are then worked out knowing it.
 */
export function Brief({ project, canEdit, engines }: { project: string; canEdit: boolean; engines?: Engines }) {
  const qc = useQueryClient();
  const query = useBrief(project);
  const [asking, setAsking] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const path = `${paths.project(project)}/brief`;
  const write = useMutation({
    mutationFn: (run: { engine: EngineChoice; model?: string }) => api.post(`${path}/generate`, run),
    onSuccess: () => {
      setAsking(false);
      void qc.invalidateQueries({ queryKey: ["brief", project] });
      void qc.invalidateQueries({ queryKey: ["activity"] });
    },
  });
  const save = useMutation({
    mutationFn: () => api.put<ProjectBrief>(path, { text: editing ?? "" }),
    onSuccess: (data) => {
      qc.setQueryData(["brief", project], data);
      setEditing(null);
    },
  });

  if (query.isPending) return <Spinner label="Loading the brief" />;
  if (query.isError) return <ErrorBox error={query.error} />;
  const { brief, running } = query.data;
  const hasEngine = !!engines && (!!engines.claude || engines.others.length > 0 || !!engines.local);
  const actions = canEdit && !running && (
    <div className="summary-actions">
      <Button size="sm" variant={brief ? "secondary" : "primary"} onClick={() => setAsking(true)}>
        {brief ? "Write again" : "Write the brief"}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setEditing(brief?.text ?? "")}>
        {brief ? "Edit" : "Write it yourself"}
      </Button>
    </div>
  );

  return (
    <div className="brief">
      {running && (
        <p className="muted summary-status" role="status">
          <span className="spinner" aria-hidden /> The brief is being written by {running}…
        </p>
      )}
      {brief ? (
        <section className="card card-pad" aria-label="Project brief">
          <div className="summary-head">
            <span className="muted small">
              {brief.model ? `Written by ${brief.model}, asked by ${brief.updatedBy}` : `Edited by ${brief.updatedBy}`} <Time iso={brief.updatedAt} />
              {brief.model && " · may contain mistakes"}
            </span>
            {actions}
          </div>
          <BriefText text={brief.text} />
          {brief.changedSince > 0 && (
            <p className="muted small">
              {pluralize(brief.changedSince, "document")} {brief.changedSince === 1 ? "was" : "were"} added or changed since this was written.
            </p>
          )}
        </section>
      ) : (
        !running && (
          <Empty title="No brief yet">
            <p>A brief says what this project is, who is in it and what its documents are. It is written from the documents' summaries, never from drafts.</p>
            {actions}
          </Empty>
        )
      )}
      <p className="hint">New documents' suggested details and tags, and the tasks found in a document, are worked out knowing the brief. It never changes a document.</p>

      <Dialog open={asking} onClose={() => setAsking(false)} title={brief ? "Write the brief again" : "Write the brief"}>
        <div className="stack">
          {engines && hasEngine ? (
            <>
              <p>Reads what the library says about each published document (title, description, tags and summary) and writes the brief in the background.{brief ? " It replaces the one there is now." : ""}</p>
              <EngineButtons engines={engines} onPick={(run) => write.mutate(run)} busy={write.isPending ? write.variables.engine : null} />
            </>
          ) : (
            <p>
              Add your Claude API key in <Link to="/settings">Settings</Link>, or write the brief yourself.
            </p>
          )}
          <ErrorBox error={write.error} />
        </div>
      </Dialog>

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title="Edit the brief"
        footer={
          <>
            <Button onClick={() => setEditing(null)}>Cancel</Button>
            <Button variant="primary" type="submit" form="edit-brief" busy={save.isPending}>
              Save
            </Button>
          </>
        }
      >
        <form
          id="edit-brief"
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label="Brief" hint="Headings on their own line: About, People, Terms, Documents. Save it empty to remove the brief.">
            {(id) => <textarea id={id} className="input" rows={16} maxLength={4000} value={editing ?? ""} onChange={(e) => setEditing(e.target.value)} />}
          </Field>
          <ErrorBox error={save.error} />
        </form>
      </Dialog>
    </div>
  );
}
