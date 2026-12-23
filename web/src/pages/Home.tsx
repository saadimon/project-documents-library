import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { api, type Project, type Visibility } from "../api";
import { ArtifactList } from "../components/ArtifactList";
import { Badge, Button, Dialog, Empty, ErrorBox, Field, PageHeader, Spinner, Time } from "../components/ui";
import { pluralize } from "../format";
import { useMe, useProjects } from "../queries";

export function VisibilityFields({ value, onChange }: { value: Visibility; onChange: (v: Visibility) => void }) {
  return (
    <fieldset className="field radio-group">
      <legend>Who can see it</legend>
      <label>
        <input type="radio" name="visibility" checked={value === "private"} onChange={() => onChange("private")} />
        <span>
          <strong>Private</strong> — only project members
        </span>
      </label>
      <label>
        <input type="radio" name="visibility" checked={value === "workspace"} onChange={() => onChange("workspace")} />
        <span>
          <strong>Workspace</strong> — everyone can view; members can edit
        </span>
      </label>
    </fieldset>
  );
}

function NewProjectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("private");
  const create = useMutation({
    mutationFn: () =>
      api.post<{ project: Project }>("/projects", {
        name,
        ...(slug.trim() ? { slug: slug.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        visibility,
      }),
    onSuccess: ({ project }) => {
      void qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
      navigate(`/p/${project.slug}`);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New project"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="new-project" busy={create.isPending} disabled={!name.trim()}>
            Create project
          </Button>
        </>
      }
    >
      <form id="new-project" className="form" onSubmit={submit}>
        <Field label="Name">{(id) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />}</Field>
        <Field label="Slug" hint="Part of every artifact reference, like billing-revamp/pricing@v2. Made from the name if blank; it can't be changed later.">
          {(id) => <input id={id} className="input" value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} placeholder="billing-revamp" />}
        </Field>
        <Field label="Description">
          {(id) => <textarea id={id} className="input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <VisibilityFields value={visibility} onChange={setVisibility} />
        <ErrorBox error={create.error} />
      </form>
    </Dialog>
  );
}

function ProjectCard({ p }: { p: Project }) {
  return (
    <Link to={`/p/${p.slug}`} className="card project-card">
      <div className="project-card-head">
        <h3>{p.name}</h3>
        <div className="badges">
          {p.archived && <Badge tone="warn">Archived</Badge>}
          <Badge tone={p.visibility === "workspace" ? "info" : "neutral"}>{p.visibility === "workspace" ? "Workspace" : "Private"}</Badge>
        </div>
      </div>
      {p.description && <p className="project-card-desc">{p.description}</p>}
      <div className="project-card-meta">
        <span>{pluralize(p.artifactCount, "artifact")}</span>
        <span>
          Updated <Time iso={p.updatedAt} />
        </span>
        <span className="role">{p.access}</span>
      </div>
    </Link>
  );
}

export function HomePage() {
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const { data: me } = useMe();
  const projects = useProjects(showArchived);
  const canWrite = !me?.readOnly;

  return (
    <div className="page">
      <PageHeader
        title="Projects"
        actions={
          canWrite && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              New project
            </Button>
          )
        }
      >
        <p className="muted">Each project collects the artifacts Claude made for it, with every version kept.</p>
      </PageHeader>

      <div className="home-grid">
        <section aria-labelledby="projects-heading">
          <div className="section-head">
            <h2 id="projects-heading" className="section-title">
              {showArchived ? "All projects" : "Active projects"}
            </h2>
            <label className="checkbox">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              Show archived
            </label>
          </div>
          {projects.isPending ? (
            <Spinner label="Loading projects" />
          ) : projects.isError ? (
            <ErrorBox error={projects.error} />
          ) : projects.data.length === 0 ? (
            <Empty title="No projects yet">
              <p>Create a project for each piece of work, then save the artifacts Claude generates into it.</p>
              {canWrite && (
                <Button variant="primary" onClick={() => setCreating(true)}>
                  Create your first project
                </Button>
              )}
            </Empty>
          ) : (
            <div className="project-grid">
              {projects.data.map((p) => (
                <ProjectCard key={p.id} p={p} />
              ))}
            </div>
          )}
        </section>

        <aside aria-labelledby="recent-heading" className="recent">
          <h2 id="recent-heading">Recently updated</h2>
          <ArtifactList
            filters={{ limit: 8 }}
            paged={false}
            showProject
            tagHref={(t) => `/search?tag=${encodeURIComponent(t)}`}
            empty={<p className="muted small">Artifacts you save will show up here.</p>}
          />
        </aside>
      </div>

      <NewProjectDialog open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}
