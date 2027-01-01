import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, paths, type DocumentDetail, type EngineChoice, type Engines, type SummaryState, type Version } from "../api";
import { useDocumentText } from "../queries";
import { ModelMenu } from "./ModelMenu";
import { Badge, Button, Dialog, ErrorBox, Field, Time } from "./ui";

/**
 * A summary's opening sentence and its "- Topic: point" lines, set as a list. Anything else
 * (older summaries, a model that ignored the layout) shows as paragraphs. Always plain text.
 */
function SummaryText({ text }: { text: string }) {
  const blocks: { list: boolean; lines: string[] }[] = [];
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const point = /^(?:[-*•–]|\d{1,2}[.)])\s+(.+)$/.exec(line)?.[1];
    const last = blocks.at(-1);
    if (point && last?.list) last.lines.push(point);
    else blocks.push({ list: point !== undefined, lines: [point ?? line] });
  }
  return blocks.map((b, i) =>
    b.list ? (
      <ul key={i} className="summary-points">
        {b.lines.map((line, j) => {
          const [, topic, rest] = /^([^:]{1,40}):\s+(.+)$/.exec(line) ?? [];
          return <li key={j}>{topic ? <><strong>{topic}:</strong> {rest}</> : line}</li>;
        })}
      </ul>
    ) : (
      <p key={i} className="summary-text">
        {b.lines[0]}
      </p>
    ),
  );
}

/**
 * A summary of what the document says and, for images and videos, what it shows: written
 * by the local model in the background, by the person's own Claude when they ask, or by
 * anyone's Claude through MCP. Labelled as generated, since models get things wrong.
 */
export function SummaryCard({
  project,
  doc,
  version,
  canEdit,
  engines,
}: {
  project: string;
  doc: DocumentDetail;
  version: Version;
  canEdit: boolean;
  engines: Engines | undefined;
}) {
  const qc = useQueryClient();
  const text = useDocumentText(project, doc.slug, version.version, true);
  /** What the person wants from the next summary ("focus on costs"); null while the field is closed. */
  const [note, setNote] = useState<string | null>(null);
  const summarize = useMutation({
    mutationFn: (run: { engine: EngineChoice; model?: string }) =>
      api.post(`${paths.document(project, doc.slug)}/summary`, { ...run, version: version.version, note: note?.trim() || undefined }),
    onSuccess: () => {
      setNote(null);
      setViewing(null); // show the new one when it arrives
      void qc.invalidateQueries({ queryKey: ["text", project, doc.slug, version.version] });
      void qc.invalidateQueries({ queryKey: ["activity"] });
    },
  });
  /** The summary version being looked at; null follows the one in use. */
  const [viewing, setViewing] = useState<number | null>(null);
  const choose = useMutation({
    mutationFn: (id: number) => api.put(`${paths.document(project, doc.slug)}/summary`, { id, version: version.version }),
    onSuccess: async () => {
      void qc.invalidateQueries({ queryKey: ["search"] });
      await qc.invalidateQueries({ queryKey: ["text", project, doc.slug] });
      setViewing(null);
    },
  });

  /** The wording being edited by hand; null when the dialog is closed. */
  const [draft, setDraft] = useState<{ summary: string; description: string } | null>(null);
  const edit = useMutation({
    mutationFn: () => api.patch(`${paths.document(project, doc.slug)}/summary`, { ...draft, version: version.version }),
    onSuccess: async () => {
      void qc.invalidateQueries({ queryKey: ["search"] });
      await qc.invalidateQueries({ queryKey: ["text", project, doc.slug] });
      setViewing(null);
      setDraft(null);
    },
  });

  const s: SummaryState | undefined = text.data?.summary;
  if (!s || s.state === "none") return null;
  // Recordings and files with nothing readable yet: a line, not a card, until there is something to say.
  if ((s.state === "waiting" || s.state === "unavailable") && !s.running) return null;

  const done = s.state === "done";
  const verb = done ? "Regenerate" : s.state === "failed" ? "Try again" : "Summarize";
  const { current, versions } = text.data!.summaryHistory;
  const index = versions.findIndex((v) => v.id === (viewing ?? current));
  const shown = done ? (versions[index] ?? s) : null;
  const isVideo = version.mimeType.startsWith("video/");
  // A picture gets a description of what it shows, which instructions don't change.
  const isImage = version.mimeType.startsWith("image/");
  const isVisual = isVideo || isImage;
  const hasEngine = !!(engines?.claude || engines?.others.length || engines?.local);
  const buttons =
    canEdit && !s.running && s.state !== "short" ? (
      <div className="summary-actions">
        <Button
          size="sm"
          variant="ghost"
          title="Your wording is saved as a new version; earlier ones stay"
          onClick={() => {
            edit.reset();
            setDraft({ summary: shown?.summary ?? "", description: shown?.description ?? "" });
          }}
        >
          {done ? "Edit" : "Write it yourself"}
        </Button>
        {hasEngine && !isImage && note === null && (
          <Button size="sm" variant="ghost" title="Say what you want from the next summary" onClick={() => setNote("")}>
            Add instructions
          </Button>
        )}
        {engines?.claude && (
          <span className="split">
            <Button
              size="sm"
              title={`Uses ${engines.claude.model}, your default model`}
              onClick={() => summarize.mutate({ engine: "claude" })}
              busy={summarize.isPending && summarize.variables.engine === "claude"}
            >
              {verb} with Claude
            </Button>
            <ModelMenu size="sm" disabled={summarize.isPending} onPick={(model) => summarize.mutate({ engine: "claude", model })} />
          </span>
        )}
        {engines?.others.map((o) => (
          <Button
            key={o.id}
            size="sm"
            variant={engines.claude ? "ghost" : "secondary"}
            title={`Uses ${o.model}, with your own key`}
            onClick={() => summarize.mutate({ engine: o.id })}
            busy={summarize.isPending && summarize.variables.engine === o.id}
          >
            {verb} with {o.name}
          </Button>
        ))}
        {engines?.local && (
          <Button size="sm" variant="ghost" onClick={() => summarize.mutate({ engine: "local" })} busy={summarize.isPending && summarize.variables.engine === "local"}>
            {verb} with local model
          </Button>
        )}
      </div>
    ) : null;

  const show = (i: number) => {
    choose.reset();
    setViewing(versions[i]!.id);
  };

  return (
    <section className="card card-pad summary-card" aria-label="Summary">
      <div className="summary-head">
        <h2 className="summary-title">Summary</h2>
        {shown && (
          <span className="muted small">
            {shown.byHand ? "Written by" : "Generated by"} {shown.model} <Time iso={shown.createdAt} />
            {!shown.byHand && " · may contain mistakes"}
          </span>
        )}
        {buttons}
      </div>
      {note !== null && canEdit && !s.running && (
        <Field label="Instructions for the next summary" hint={`Such as "focus on costs" or "write in Urdu". Then choose ${verb} above. They are shown with the summary.`}>
          {(id) => (
            <span className="inline-form">
              <input
                id={id}
                className="input"
                maxLength={300}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setNote(null)}
                autoFocus
              />
              <Button onClick={() => setNote(null)}>Cancel</Button>
            </span>
          )}
        </Field>
      )}
      {s.running ? (
        <p className="muted summary-status" role="status">
          <span className="spinner" aria-hidden /> Being summarized by {s.running}…
        </p>
      ) : null}
      {shown && (
        <>
          {"note" in shown && shown.note && <p className="muted small summary-note">Written to the instructions: “{shown.note}”</p>}
          {shown.summary && <SummaryText text={shown.summary} />}
          {shown.description && (
            <p className="summary-text">
              {isVideo && shown.summary ? <span className="muted">On screen: </span> : null}
              {shown.description}
            </p>
          )}
        </>
      )}
      {shown && versions.length > 1 && index >= 0 && (
        <div className="summary-versions" role="group" aria-label="Summary versions">
          <Button size="sm" variant="ghost" aria-label="Earlier summary" disabled={index === 0} onClick={() => show(index - 1)}>
            ‹
          </Button>
          <span className="small" aria-live="polite">
            Version {index + 1} of {versions.length}
          </span>
          <Button size="sm" variant="ghost" aria-label="Later summary" disabled={index === versions.length - 1} onClick={() => show(index + 1)}>
            ›
          </Button>
          {versions[index]!.id === current ? (
            <Badge tone="info">In use</Badge>
          ) : (
            canEdit &&
            !s.running && (
              <Button size="sm" onClick={() => choose.mutate(versions[index]!.id)} busy={choose.isPending}>
                Use this version
              </Button>
            )
          )}
        </div>
      )}
      {choose.isError && <ErrorBox error={choose.error} />}
      {s.state === "failed" && !s.running && <p className="muted summary-status">Couldn't write a summary: {s.error}</p>}
      {s.state === "short" && !s.running && (
        <p className="muted summary-status">
          Not summarized: at under {s.minChars} characters, this document is quicker to read than a summary would be.
        </p>
      )}
      {s.state === "queued" && !s.running && <p className="muted summary-status">Waiting for the local model to summarize it.</p>}
      {s.state === "missing" && !s.running && (
        <p className="muted summary-status">
          No summary yet.{" "}
          {!engines?.claude && !engines?.others.length && (
            <>
              Add your Claude API key in <Link to="/settings">Settings</Link>, or ask Claude to summarize it through the
              MCP connector.
            </>
          )}
        </p>
      )}
      {s.lastError && <p className="muted summary-status">The last attempt failed and the earlier summary was kept: {s.lastError}</p>}
      {summarize.isError && <ErrorBox error={summarize.error} />}
      <Dialog
        open={draft !== null}
        onClose={() => setDraft(null)}
        title={done ? "Edit the summary" : "Write the summary"}
        footer={
          <>
            <Button onClick={() => setDraft(null)}>Cancel</Button>
            <Button variant="primary" type="submit" form="edit-summary" busy={edit.isPending}>
              Save as a new version
            </Button>
          </>
        }
      >
        {draft && (
          <form
            id="edit-summary"
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              edit.mutate();
            }}
          >
            <Field label="Summary" hint='Plain text. A line that starts with "- Label: " becomes a point in the list. Shown wherever this file is, and used by search.'>
              {(id) => <textarea id={id} className="input" rows={10} maxLength={10000} value={draft.summary} onChange={(e) => setDraft({ ...draft, summary: e.target.value })} autoFocus />}
            </Field>
            {(isVisual || draft.description) && (
              <Field label="What it shows">
                {(id) => <textarea id={id} className="input" rows={4} maxLength={10000} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />}
              </Field>
            )}
            <ErrorBox error={edit.error} />
          </form>
        )}
      </Dialog>
    </section>
  );
}
