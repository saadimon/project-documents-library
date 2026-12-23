import { ArtifactList, NoMatches } from "../components/ArtifactList";
import { Empty, PageHeader } from "../components/ui";
import { useProjects } from "../queries";
import { FilterBar, useFilterParams } from "./Project";

export function SearchPage() {
  const f = useFilterParams();
  const projects = useProjects();
  const project = f.params.get("project") ?? "";
  const any = Boolean(f.q || f.type || f.tags.length || project);

  return (
    <div className="page">
      <PageHeader title="Search">
        <p className="muted">
          Search every project you can see. Words match as prefixes, so <code>invoic</code> finds “invoice” and “invoicing”. Click a tag on any result to
          narrow down.
        </p>
      </PageHeader>
      <FilterBar
        q={f.q}
        setQ={f.setQ}
        type={f.type}
        setType={f.setType}
        tags={f.tags}
        removeTag={f.removeTag}
        extra={
          <select
            className="input filter-type"
            aria-label="Project"
            value={project}
            onChange={(e) => f.update((p) => (e.target.value ? p.set("project", e.target.value) : p.delete("project")))}
          >
            <option value="">All projects</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        }
      />
      <ArtifactList
        filters={{ q: f.q, type: f.type, tags: f.tags, project: project || undefined }}
        showProject
        tagHref={f.addTagHref}
        empty={
          any ? (
            <NoMatches
              onClear={() => {
                f.clear();
                f.update((p) => p.delete("project"));
              }}
            />
          ) : (
            <Empty title="No artifacts yet">Artifacts saved to any project you can see will appear here.</Empty>
          )
        }
      />
    </div>
  );
}
