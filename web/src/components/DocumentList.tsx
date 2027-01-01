import { Link } from "react-router";
import type { DocumentSummary } from "../api";
import { useDocumentSearch, type SearchFilters } from "../queries";
import { Badge, Button, Empty, ErrorBox, Snippet, Spinner, TagChip, Time, TypeBadge } from "./ui";

export function documentUrl(a: { project: string; slug: string }, version?: number) {
  return `/p/${a.project}/d/${a.slug}${version ? `?v=${version}` : ""}`;
}

function Row({
  a,
  showProject,
  tagHref,
  action,
  find,
}: {
  a: DocumentSummary;
  /** The words searched for, to open the document's text at them. */
  find: string;
  showProject: boolean;
  tagHref: (tag: string) => string;
  action?: (a: DocumentSummary) => React.ReactNode;
}) {
  return (
    <li className="document-row">
      <div className="document-row-main">
        <div className="document-row-title">
          {a.deleted ? <span className="title">{a.title}</span> : <Link className="title" to={documentUrl(a)}>{a.title}</Link>}
          <TypeBadge type={a.type} />
          {a.draft && <Badge tone="warn" title="Only its author and admins can see it until it is published">Draft</Badge>}
          {a.match === "meaning" && (
            <Badge title="Found by meaning: it doesn't contain your search words">Related</Badge>
          )}
        </div>
        <div className="document-row-meta">
          <code className="ref">{showProject ? a.ref : a.slug}</code>
          <span>v{a.latestVersion}</span>
          <span>
            {a.createdBy.name} · <Time iso={a.updatedAt} />
          </span>
        </div>
        {a.snippet ? <Snippet parts={a.snippet} /> : a.description && <p className="document-row-desc">{a.description}</p>}
        {find && !a.deleted && a.snippet?.some((part) => part.match) && (
          <Link className="small" to={`${documentUrl(a)}?tab=source&find=${encodeURIComponent(find)}`}>
            Show in the text
          </Link>
        )}
        {a.tags.length > 0 && (
          <div className="tag-list">
            {a.tags.map((t) => (
              <TagChip key={t} tag={t} to={tagHref(t)} />
            ))}
          </div>
        )}
      </div>
      {action && <div className="document-row-action">{action(a)}</div>}
    </li>
  );
}

/** A paged list of documents for any set of search filters. */
export function DocumentList({
  filters,
  showProject = false,
  tagHref,
  empty,
  action,
  paged = true,
}: {
  filters: SearchFilters;
  paged?: boolean;
  showProject?: boolean;
  tagHref: (tag: string) => string;
  empty: React.ReactNode;
  action?: (a: DocumentSummary) => React.ReactNode;
}) {
  const q = useDocumentSearch(filters);
  if (q.isPending) return <Spinner label="Loading documents" />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const items = q.data.pages.flatMap((p) => p.items);
  if (items.length === 0) return <>{empty}</>;
  return (
    <>
      <ul className="document-list">
        {items.map((a) => (
          <Row key={a.id} a={a} find={filters.q?.trim() ?? ""} showProject={showProject} tagHref={tagHref} action={action} />
        ))}
      </ul>
      {paged && q.hasNextPage && (
        <div className="load-more">
          <Button onClick={() => q.fetchNextPage()} busy={q.isFetchingNextPage}>
            Load more
          </Button>
        </div>
      )}
    </>
  );
}

export function NoMatches({ onClear }: { onClear?: () => void }) {
  return (
    <Empty title="No documents match these filters">
      {onClear && (
        <Button variant="ghost" onClick={onClear}>
          Clear filters
        </Button>
      )}
    </Empty>
  );
}
