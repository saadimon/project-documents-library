import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api, qs, type AskConversation, type AskSource, type AskTurn, type EngineChoice, type Engines } from "../api";
import { pluralize, timeAgo } from "../format";
import { Button, ConfirmDialog, ErrorBox } from "./ui";

const link = (s: AskSource) => `/p/${s.project}/d/${s.slug}${s.ref.includes("@v") ? `?v=${s.version}` : ""}`;

/** An answer's text, with each [n] linked to the source it cites. Always plain text. */
function Answer({ text, sources }: { text: string; sources: AskSource[] }) {
  return text.split(/\n{2,}/).map((block, i) => (
    <p key={i} className="ask-answer">
      {block.split(/(\[\d{1,2}\])/).map((part, j) => {
        const source = /^\[\d{1,2}\]$/.test(part) ? sources.find((s) => s.n === Number(part.slice(1, -1))) : undefined;
        return source ? (
          <Link key={j} to={link(source)} title={source.title} className="ask-cite">
            {part}
          </Link>
        ) : (
          <Fragment key={j}>{part}</Fragment>
        );
      })}
    </p>
  ));
}

/** An answer being written: shows it as it arrives, and can stop it. */
function Writing({ turn, onTurn }: { turn: AskTurn; onTurn: (turn: AskTurn) => void }) {
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    // The browser reconnects a dropped stream by itself, and is then sent the answer so far.
    const events = new EventSource(`/api/ask/turns/${turn.id}/events`);
    events.onmessage = (e) => {
      const next = JSON.parse(e.data) as AskTurn;
      if (next.state !== "running") events.close();
      onTurn(next);
    };
    return () => events.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn.id]);
  return (
    <>
      {turn.answer && <Answer text={turn.answer} sources={[]} />}
      <p className="muted summary-status ask-writing" role="status">
        <span className="spinner" aria-hidden /> {turn.answer ? "Writing" : turn.step || "Finding what to read"}…
        <Button size="sm" onClick={() => api.post(`/ask/turns/${turn.id}/stop`).catch(setError)}>
          Stop
        </Button>
      </p>
      <ErrorBox error={error} />
    </>
  );
}

function Turn({ turn, onTurn }: { turn: AskTurn; onTurn: (turn: AskTurn) => void }) {
  return (
    <section className="card card-pad ask-turn" aria-label={turn.question}>
      <p className="ask-question">{turn.question}</p>
      {turn.state === "running" && <Writing turn={turn} onTurn={onTurn} />}
      {turn.state === "failed" && <ErrorBox error={turn.error} />}
      {turn.withheld && <p className="muted">This answer was written from a document you can no longer see, so it isn't shown.</p>}
      {turn.state !== "running" && turn.answer && (
        <>
          <Answer text={turn.answer} sources={turn.sources} />
          {!!turn.sources.length && (
            <ol className="ask-sources">
              {turn.sources.map((s) => (
                <li key={s.n} value={s.n}>
                  <Link to={link(s)}>{s.title}</Link> <code className="ref">{s.ref}</code>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
      {turn.state === "stopped" && <p className="muted small">Stopped{turn.answer ? " before it was finished" : " before anything was written"}.</p>}
      {turn.state === "done" && turn.model && <p className="muted small">Answered by {turn.model} from the documents listed · may contain mistakes</p>}
    </section>
  );
}

interface Conversation {
  id: string;
  turns: AskTurn[];
}

/**
 * A question box over one document, one project, or everything the person can see. Answers
 * come from the documents' text and cite them, and are kept as conversations only the asker sees.
 */
export function Ask({ project, document, version, engines }: { project?: string; document?: string; version?: number; engines: Engines | undefined }) {
  const choices: { id: EngineChoice; label: string }[] = [
    ...(engines?.claude ? [{ id: "claude", label: `Claude (${engines.claude.model})` }] : []),
    ...(engines?.others ?? []).map((o) => ({ id: o.id, label: `${o.name} (${o.model})` })),
    ...(engines?.local ? [{ id: "local", label: `Local model (${engines.local.model})` }] : []),
  ];
  const qc = useQueryClient();
  const [engine, setEngine] = useState<EngineChoice | null>(null);
  const [question, setQuestion] = useState("");
  /** The conversation on screen; none is a new one. */
  const [open, setOpen] = useState<string | null>(null);
  /** The conversation being asked about deleting. */
  const [deleting, setDeleting] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<unknown>(null);
  const listKey = ["ask", "conversations", project ?? "", document ?? ""];
  const saved = useQuery({
    queryKey: listKey,
    queryFn: () => api.get<{ conversations: AskConversation[] }>(`/ask/conversations${qs({ project, document })}`),
    enabled: choices.length > 0,
  });
  const conversation = useQuery({ queryKey: ["ask", "conversation", open], queryFn: () => api.get<Conversation>(`/ask/conversations/${open}`), enabled: !!open });
  const turns = (open && conversation.data?.turns) || [];
  const chosen = engine ?? choices[0]?.id;
  const busy = turns.some((t) => t.state === "running");
  const scope = document ? "this document" : project ? "this project's documents" : "every document you can see";

  /** Puts a turn, new or with more of its answer, into the conversation held on this page. */
  const putTurn = (id: string, turn: AskTurn) => {
    qc.setQueryData<Conversation>(["ask", "conversation", id], (c) => ({
      id,
      turns: c?.turns.some((t) => t.id === turn.id) ? c.turns.map((t) => (t.id === turn.id ? turn : t)) : [...(c?.turns ?? []), turn],
    }));
    if (turn.state !== "running") void qc.invalidateQueries({ queryKey: listKey });
  };
  const ask = async (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q || !chosen || busy) return;
    setError(null);
    try {
      const started = await api.post<{ conversation: string; turn: AskTurn }>("/ask", { question: q, conversation: open ?? undefined, project, document, version, engine: chosen });
      putTurn(started.conversation, started.turn);
      setOpen(started.conversation);
      setQuestion("");
      void qc.invalidateQueries({ queryKey: listKey });
    } catch (err) {
      setError(err);
    }
  };
  const remove = async () => {
    try {
      await api.delete(`/ask/conversations/${deleting}`);
      if (deleting === open) setOpen(null);
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: listKey });
    } catch (err) {
      setError(err);
    }
  };

  if (!choices.length) {
    return (
      <p className="muted">
        To ask questions about {scope}, add your Claude API key in <Link to="/settings">Settings</Link>.
      </p>
    );
  }
  const earlier = saved.data?.conversations ?? [];
  const current = earlier.find((c) => c.id === open);
  /** A conversation about one document, opened from its project: follow-ups stay on that document. */
  const about = !document && current?.document ? current.document : null;
  const wanted = filter.trim().toLowerCase();
  const listed = earlier.filter((c) => !wanted || `${c.title} ${c.document?.title ?? ""}`.toLowerCase().includes(wanted));
  return (
    <div className="ask">
      {open && (
        <div className="ask-open">
          <Button size="sm" onClick={() => setOpen(null)}>
            ← Conversations
          </Button>
          <div className="ask-open-title">
            <strong>{current?.title ?? turns[0]?.question}</strong>
            {about && (
              <span className="muted small">
                About <Link to={`/p/${project}/d/${about.slug}`}>{about.title}</Link>
              </span>
            )}
          </div>
          <Button size="sm" variant="ghost" onClick={() => setDeleting(open)}>
            Delete
          </Button>
        </div>
      )}
      {open && conversation.isError && <ErrorBox error={conversation.error} />}
      {turns.map((t) => (
        <Turn key={t.id} turn={t} onTurn={(turn) => putTurn(open!, turn)} />
      ))}
      <form className="ask-form" onSubmit={ask}>
        <textarea
          className="input"
          aria-label="Question"
          placeholder={about ? `Ask a follow-up about ${about.title}` : turns.length ? "Ask a follow-up" : `Ask about ${scope}`}
          rows={2}
          maxLength={1000}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) void ask(e);
          }}
        />
        <div className="ask-actions">
          {choices.length > 1 && (
            <select className="input input-sm" aria-label="Answer with" value={chosen} onChange={(e) => setEngine(e.target.value)}>
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          )}
          <Button type="submit" variant="primary" disabled={!question.trim() || busy}>
            Ask
          </Button>
        </div>
      </form>
      <ErrorBox error={error} />
      <p className="hint">
        Answers are written from the text of {about ? `“${about.title}”` : scope} and the task list. Conversations are saved for you alone, until you delete them.
      </p>
      {!open && earlier.length > 0 && (
        <section className="ask-saved" aria-label="Earlier conversations">
          <div className="ask-saved-head">
            <h3>Earlier conversations</h3>
            {earlier.length > 6 && (
              <input className="input input-sm" type="search" aria-label="Find a conversation" placeholder="Find a conversation" value={filter} onChange={(e) => setFilter(e.target.value)} />
            )}
          </div>
          <ul className="ask-saved-list">
            {listed.map((c) => (
              <li key={c.id}>
                <button type="button" className="ask-saved-item" onClick={() => setOpen(c.id)}>
                  <span className="ask-saved-title">{c.title}</span>
                  <span className="muted small">
                    {!document && c.document && `About ${c.document.title} · `}
                    {pluralize(c.turns, "question")} · {timeAgo(c.updatedAt)}
                  </span>
                </button>
                <Button size="sm" variant="ghost" aria-label={`Delete “${c.title}”`} onClick={() => setDeleting(c.id)}>
                  Delete
                </Button>
              </li>
            ))}
          </ul>
          {!listed.length && <p className="muted small">No conversation matches “{filter.trim()}”.</p>}
        </section>
      )}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} onConfirm={remove} title="Delete this conversation?" confirmLabel="Delete">
        Its questions and answers are removed for good. The documents aren't touched.
      </ConfirmDialog>
    </div>
  );
}
