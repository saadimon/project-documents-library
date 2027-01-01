import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { api, type OtherResults } from "../api";
import { Ask } from "../components/Ask";
import { DocumentList, documentUrl, NoMatches } from "../components/DocumentList";
import { Badge, Button, Empty, ErrorBox, PageHeader, Snippet, Spinner, Tabs, Time } from "../components/ui";
import { TASK_STATUS_LABELS } from "../format";
import { useMe, useOtherResults, useProjects, useSavedSearches, useSearchAuthors, type SearchFilters } from "../queries";
import { FilterBar, useFilterParams } from "./Project";

type Kind = "documents" | "tasks" | "comments" | "summaries";

const MB = 1024 * 1024;
/** File sizes to filter by, as the bytes of a document's latest version. */
const SIZES: Record<string, { label: string; minSize?: number; maxSize?: number }> = {
  small: { label: "Under 1 MB", maxSize: MB - 1 },
  medium: { label: "1 to 10 MB", minSize: MB, maxSize: 10 * MB },
  large: { label: "Over 10 MB", minSize: 10 * MB + 1 },
  huge: { label: "Over 100 MB", minSize: 100 * MB + 1 },
};

/** The start of a day picked in a date field (YYYY-MM-DD), in the person's own time zone; `plus` days later. */
function dayStart(day: string, plus = 0): string | undefined {
  const d = new Date(`${day}T00:00`);
  if (!day || Number.isNaN(d.getTime())) return undefined;
  d.setDate(d.getDate() + plus);
  return d.toISOString();
}

/** A person's kept searches, and a way to keep the one on screen. */
function SavedSearches({ query, suggested, canSave }: { query: string; suggested: string; canSave: boolean }) {
  const qc = useQueryClient();
  const saved = useSavedSearches();
  const [name, setName] = useState<string | null>(null); // null: not naming one
  const done = () => qc.invalidateQueries({ queryKey: ["searches"] });
  const save = useMutation({
    mutationFn: () => api.post("/searches", { name, query }),
    onSuccess: () => {
      setName(null);
      return done();
    },
  });
  const remove = useMutation({ mutationFn: (id: string) => api.delete(`/searches/${id}`), onSuccess: done });
  const list = saved.data ?? [];
  const kept = list.some((s) => s.query === query);
  if (!list.length && !canSave) return null;
  return (
    <div className="saved-searches">
      {list.length > 0 && <span className="muted small">Saved:</span>}
      {list.map((s) => (
        <span key={s.id} className={s.query === query ? "saved-search saved-search-current" : "saved-search"}>
          <Link to={`/search?${s.query}`}>{s.name}</Link>
          <button type="button" aria-label={`Delete the saved search ${s.name}`} title="Delete" onClick={() => remove.mutate(s.id)} disabled={remove.isPending}>
            ×
          </button>
        </span>
      ))}
      {canSave && !kept && name === null && (
        <Button size="sm" onClick={() => setName(suggested)}>
          Save this search
        </Button>
      )}
      {name !== null && (
        <form
          className="inline-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (name.trim()) save.mutate();
          }}
        >
          <input
            className="input input-sm"
            aria-label="Name for this search"
            placeholder="Name for this search"
            value={name}
            maxLength={80}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setName(null)}
          />
          <Button size="sm" variant="primary" type="submit" busy={save.isPending} disabled={!name.trim()}>
            Save
          </Button>
          <Button size="sm" onClick={() => setName(null)}>
            Cancel
          </Button>
        </form>
      )}
      <ErrorBox error={save.error ?? remove.error} />
    </div>
  );
}

/** Tasks, comments or summaries that matched, each leading to where it sits on its document. */
function OtherList({ kind, found }: { kind: Exclude<Kind, "documents">; found: OtherResults }) {
  const rows =
    kind === "tasks"
      ? found.tasks.map((t) => ({ key: t.id, ...t, to: `${documentUrl(t.document)}?tab=tasks`, meta: <Badge>{TASK_STATUS_LABELS[t.status]}</Badge> }))
      : kind === "comments"
        ? found.comments.map((c) => ({
            key: c.id,
            ...c,
            to: `${documentUrl(c.document)}?tab=comments`,
            meta: (
              <span>
                {c.author} · <Time iso={c.createdAt} />
              </span>
            ),
          }))
        : found.summaries.map((s) => ({ key: `${s.document.project}/${s.document.slug}`, ...s, to: documentUrl(s.document), meta: null }));
  if (!rows.length) return <Empty title={`No ${kind} match these words`} />;
  return (
    <ul className="document-list other-results">
      {rows.map((r) => (
        <li key={r.key} className="document-row">
          <div className="document-row-main">
            <Snippet parts={r.snippet} />
            <div className="document-row-meta">
              <span>
                {kind === "summaries" ? "Summary of" : "On"} <Link to={r.to}>{r.document.title}</Link>
              </span>
              <code className="ref">
                {r.document.project}/{r.document.slug}
              </code>
              {r.meta}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function SearchPage() {
  const f = useFilterParams();
  const projects = useProjects();
  const authors = useSearchAuthors();
  const { data: me } = useMe();
  const get = (key: string) => f.params.get(key) ?? "";
  const set = (key: string, value: string) => f.update((p) => (value ? p.set(key, value) : p.delete(key)));
  const project = get("project");
  const [author, from, to, size] = [get("author"), get("from"), get("to"), get("size")];
  const any = Boolean(f.q || f.type || f.tags.length || project || author || from || to || size);

  const filters: SearchFilters = {
    q: f.q,
    type: f.type,
    tags: f.tags,
    ...(project ? { project } : {}),
    ...(author ? { author } : {}),
    ...(dayStart(from) ? { updatedSince: dayStart(from)! } : {}),
    ...(dayStart(to, 1) ? { updatedBefore: dayStart(to, 1)! } : {}),
    ...(SIZES[size]?.minSize !== undefined ? { minSize: SIZES[size].minSize } : {}),
    ...(SIZES[size]?.maxSize !== undefined ? { maxSize: SIZES[size].maxSize } : {}),
  };
  const other = useOtherResults(filters);
  const kind = (f.q.trim() && (get("kind") as Kind)) || "documents";
  const count = (k: Exclude<Kind, "documents">) => (other.data ? ` (${other.data[k].length})` : "");

  // What a saved search keeps: the words and filters, not which kind of result was on screen.
  const kept = new URLSearchParams(f.params);
  kept.delete("kind");

  return (
    <div className="page">
      <PageHeader title="Search">
        <p className="muted">
          Search every project you can see. Words match as prefixes, so <code>invoic</code> finds “invoice” and “invoicing”. Click a tag on any result to
          narrow down.
        </p>
      </PageHeader>
      {!me?.readOnly && (
        <details className="ask-library">
          <summary>Ask a question instead</summary>
          <Ask project={project || undefined} engines={me?.engines} />
        </details>
      )}
      <SavedSearches query={kept.toString()} suggested={f.q.trim()} canSave={any && !me?.readOnly} />
      <FilterBar
        q={f.q}
        setQ={f.setQ}
        type={f.type}
        setType={f.setType}
        tags={f.tags}
        removeTag={f.removeTag}
        extra={
          <>
            <select className="input filter-type" aria-label="Project" value={project} onChange={(e) => set("project", e.target.value)}>
              <option value="">All projects</option>
              {(projects.data ?? []).map((p) => (
                <option key={p.slug} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>
            <select className="input filter-type" aria-label="Author" value={author} onChange={(e) => set("author", e.target.value)}>
              <option value="">Anyone</option>
              {(authors.data ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <select className="input filter-type" aria-label="File size" value={size} onChange={(e) => set("size", e.target.value)}>
              <option value="">Any size</option>
              {Object.entries(SIZES).map(([id, s]) => (
                <option key={id} value={id}>
                  {s.label}
                </option>
              ))}
            </select>
            <label className="inline-field">
              Updated from
              <input className="input filter-date" type="date" value={from} max={to || undefined} onChange={(e) => set("from", e.target.value)} />
            </label>
            <label className="inline-field">
              to
              <input className="input filter-date" type="date" value={to} min={from || undefined} onChange={(e) => set("to", e.target.value)} />
            </label>
          </>
        }
      />
      {f.q.trim() && (
        <Tabs
          label="Kind of result"
          value={kind}
          onChange={(k) => set("kind", k === "documents" ? "" : k)}
          tabs={[
            { id: "documents", label: "Documents" },
            { id: "tasks", label: `Tasks${count("tasks")}` },
            { id: "comments", label: `Comments${count("comments")}` },
            { id: "summaries", label: `Summaries${count("summaries")}` },
          ]}
        />
      )}
      {kind !== "documents" ? (
        other.isError ? (
          <ErrorBox error={other.error} />
        ) : other.data ? (
          <OtherList kind={kind} found={other.data} />
        ) : (
          <Spinner label="Searching" />
        )
      ) : (
        <DocumentList
          filters={filters}
          showProject
          tagHref={f.addTagHref}
          empty={
            any ? (
              <NoMatches
                onClear={() => {
                  f.clear();
                  f.update((p) => ["project", "author", "from", "to", "size"].forEach((key) => p.delete(key)));
                }}
              />
            ) : (
              <Empty title="No documents yet">Documents saved to any project you can see will appear here.</Empty>
            )
          }
        />
      )}
    </div>
  );
}
