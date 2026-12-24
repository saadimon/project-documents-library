import { Link } from "react-router";
import type { ArtifactSummary } from "../api";
import { useArtifactSearch, type SearchFilters } from "../queries";
import { Badge, Button, Empty, ErrorBox, Snippet, Spinner, TagChip, Time, TypeBadge } from "./ui";

export function artifactUrl(a: { project: string; slug: string }, version?: number) {
  return `/p/${a.project}/a/${a.slug}${version ? `?v=${version}` : ""}`;
}

function Row({
  a,
  showProject,
  tagHref,
  action,
}: {
  a: ArtifactSummary;
  showProject: boolean;
  tagHref: (tag: string) => string;
  action?: (a: ArtifactSummary) => React.ReactNode;
}) {
  return (
    <li className="artifact-row">
      <div className="artifact-row-main">
        <div className="artifact-row-title">
          {a.deleted ? <span className="title">{a.title}</span> : <Link className="title" to={artifactUrl(a)}>{a.title}</Link>}
          <TypeBadge type={a.type} />
          {a.match === "meaning" && (
            <Badge title="Found by meaning: it doesn't contain your search words">Related</Badge>
          )}
        </div>
        <div className="artifact-row-meta">
          <code className="ref">{showProject ? a.ref : a.slug}</code>
          <span>v{a.latestVersion}</span>
          <span>
            {a.createdBy.name} · <Time iso={a.updatedAt} />
          </span>
        </div>
        {a.snippet ? <Snippet parts={a.snippet} /> : a.description && <p className="artifact-row-desc">{a.description}</p>}
        {a.tags.length > 0 && (
          <div className="tag-list">
            {a.tags.map((t) => (
              <TagChip key={t} tag={t} to={tagHref(t)} />
            ))}
          </div>
        )}
      </div>
      {action && <div className="artifact-row-action">{action(a)}</div>}
    </li>
  );
}

/** A paged list of artifacts for any set of search filters. */
export function ArtifactList({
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
  action?: (a: ArtifactSummary) => React.ReactNode;
}) {
  const q = useArtifactSearch(filters);
  if (q.isPending) return <Spinner label="Loading artifacts" />;
  if (q.isError) return <ErrorBox error={q.error} />;
  const items = q.data.pages.flatMap((p) => p.items);
  if (items.length === 0) return <>{empty}</>;
  return (
    <>
      <ul className="artifact-list">
        {items.map((a) => (
          <Row key={a.id} a={a} showProject={showProject} tagHref={tagHref} action={action} />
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
    <Empty title="No artifacts match these filters">
      {onClear && (
        <Button variant="ghost" onClick={onClear}>
          Clear filters
        </Button>
      )}
    </Empty>
  );
}
