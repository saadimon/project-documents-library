import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router";
import { api, type Invite, type Role, type User } from "../api";
import { Badge, Button, ConfirmDialog, CopyButton, Empty, ErrorBox, PageHeader, Spinner, Tabs, Time } from "../components/ui";
import { bytes, dateTime, pluralize } from "../format";
import { useAudit, useInvites, useMe, useSystem, useUsers } from "../queries";

function UsersTab() {
  const { data: me } = useMe();
  const users = useUsers();
  const qc = useQueryClient();
  const update = useMutation({
    mutationFn: (v: { id: string; patch: Partial<Pick<User, "role" | "disabled">> }) => api.patch(`/admin/users/${v.id}`, v.patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["users"] });
      void qc.invalidateQueries({ queryKey: ["directory"] });
    },
  });
  if (users.isPending) return <Spinner />;
  if (users.isError) return <ErrorBox error={users.error} />;
  return (
    <>
      <ErrorBox error={update.error} />
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Status</th>
              <th>Joined</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {users.data.map((u) => {
              const self = u.id === me?.user.id;
              return (
                <tr key={u.id} className={u.disabled ? "row-disabled" : undefined}>
                  <td>
                    {u.name}
                    {self && <span className="muted"> (you)</span>}
                  </td>
                  <td className="muted">{u.email}</td>
                  <td>
                    <select
                      className="input input-sm"
                      aria-label={`Role for ${u.name}`}
                      value={u.role}
                      onChange={(e) => update.mutate({ id: u.id, patch: { role: e.target.value as Role } })}
                    >
                      <option value="member">Member</option>
                      <option value="admin">Admin</option>
                    </select>
                  </td>
                  <td>{u.disabled ? <Badge tone="warn">Disabled</Badge> : <Badge tone="ok">Active</Badge>}</td>
                  <td className="muted">
                    <Time iso={u.createdAt} />
                  </td>
                  <td className="actions">
                    {!self && (
                      <Button size="sm" variant="ghost" onClick={() => update.mutate({ id: u.id, patch: { disabled: !u.disabled } })}>
                        {u.disabled ? "Enable" : "Disable"}
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted small">Disabling someone signs them out and stops their API tokens. Their documents stay.</p>
    </>
  );
}

function InvitesTab() {
  const invites = useInvites();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [created, setCreated] = useState<(Invite & { url: string; emailed: boolean; emailError: string | null }) | null>(null);
  const create = useMutation({
    mutationFn: () => api.post<Invite & { url: string; token: string; emailed: boolean; emailError: string | null }>("/admin/invites", { role, ...(email.trim() ? { email: email.trim() } : {}) }),
    onSuccess: (inv) => {
      setCreated(inv);
      setEmail("");
      void qc.invalidateQueries({ queryKey: ["invites"] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/invites/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["invites"] }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  return (
    <div className="stack">
      <form className="inline-form" onSubmit={submit}>
        <input className="input" type="email" placeholder="Email (optional: locks the invite to this address)" aria-label="Email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <select className="input" aria-label="Role" value={role} onChange={(e) => setRole(e.target.value as Role)}>
          <option value="member">Member</option>
          <option value="admin">Admin</option>
        </select>
        <Button type="submit" variant="primary" busy={create.isPending}>
          Create invite link
        </Button>
      </form>
      <ErrorBox error={create.error ?? revoke.error} />
      {created && (
        <div className="callout" role="status">
          <p>
            <strong>{created.emailed ? `The link was emailed to ${created.email}.` : `Send this link${created.email ? ` to ${created.email}` : ""}.`}</strong> It
            works once and expires {dateTime(created.expiresAt)}. It won't be shown again.
          </p>
          {created.emailError && <p className="danger-text">The email couldn't be sent, so pass the link on yourself: {created.emailError}</p>}
          <div className="secret">
            <code>{created.url}</code>
            <CopyButton text={created.url} />
          </div>
          <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
            Done
          </Button>
        </div>
      )}
      {invites.isPending ? (
        <Spinner />
      ) : invites.isError ? (
        <ErrorBox error={invites.error} />
      ) : invites.data.length === 0 ? (
        <p className="muted small">No pending invites.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>For</th>
                <th>Role</th>
                <th>Created</th>
                <th>Expires</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {invites.data.map((i) => (
                <tr key={i.id}>
                  <td>{i.email ?? <span className="muted">Anyone with the link</span>}</td>
                  <td className="role">{i.role}</td>
                  <td className="muted">
                    <Time iso={i.createdAt} />
                  </td>
                  <td className="muted">
                    <Time iso={i.expiresAt} />
                  </td>
                  <td className="actions">
                    <Button size="sm" variant="ghost" className="danger-text" onClick={() => revoke.mutate(i.id)}>
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function AuditTab() {
  const audit = useAudit();
  if (audit.isPending) return <Spinner />;
  if (audit.isError) return <ErrorBox error={audit.error} />;
  const entries = audit.data.pages.flatMap((p) => p.entries);
  if (!entries.length) return <Empty title="No activity yet" />;
  return (
    <>
      <div className="table-wrap">
        <table className="table table-dense">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Action</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="muted nowrap">{dateTime(e.createdAt)}</td>
                <td>{e.userEmail ?? <span className="muted">Deleted user</span>}</td>
                <td>
                  <code>{e.action}</code>
                </td>
                <td className="muted audit-details">
                  {Object.entries(e.details)
                    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
                    .join(" · ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {audit.hasNextPage && (
        <div className="load-more">
          <Button onClick={() => audit.fetchNextPage()} busy={audit.isFetchingNextPage}>
            Load more
          </Button>
        </div>
      )}
    </>
  );
}

function uptime(seconds: number): string {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} days`;
}

function SystemTab() {
  const system = useSystem();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const cleanup = useMutation({
    mutationFn: () => api.post<{ blobs: number; bytes: number }>("/admin/storage/cleanup", { dryRun: false }),
    onSuccess: () => {
      setConfirming(false);
      void qc.invalidateQueries({ queryKey: ["system"] });
      void qc.invalidateQueries({ queryKey: ["audit"] });
    },
  });
  if (system.isPending) return <Spinner />;
  if (system.isError) return <ErrorBox error={system.error} />;
  const { app, counts, storage, semanticSearch: semantic, textExtraction: text, summaries } = system.data;
  const yes = (ok: boolean, what: string) => (ok ? <Badge tone="ok">On</Badge> : <span className="muted small">{what}</span>);
  return (
    <div className="stack settings-stack">
      <section className="card card-pad">
        <h2>Backup</h2>
        <p className="muted">
          Downloads a <code>.tar.gz</code> with a consistent snapshot of the database, every stored file it references and the preview signing key. The app
          keeps running while it's made. It holds password hashes and all content, so store it somewhere private.
        </p>
        <a className="btn btn-primary" href="/api/admin/backup" download>
          Download backup
        </a>
        <p className="muted small">
          To restore, stop the app, extract the archive into an empty data directory (<code>tar -xzf backup.tar.gz -C /data</code>) and start it again.
        </p>
      </section>

      <section className="card card-pad">
        <h2>Storage</h2>
        <dl className="stats">
          <div>
            <dt>Database</dt>
            <dd>{bytes(storage.databaseBytes)}</dd>
          </div>
          <div>
            <dt>Stored files</dt>
            <dd>
              {bytes(storage.blobBytes)} <span className="muted small">in {pluralize(storage.blobCount, "file")}</span>
            </dd>
          </div>
          <div>
            <dt>Documents</dt>
            <dd>
              {counts.documents} <span className="muted small">with {pluralize(counts.versions, "version")}</span>
            </dd>
          </div>
          <div>
            <dt>Projects · users</dt>
            <dd>
              {counts.projects} · {counts.users}
            </dd>
          </div>
        </dl>
        {storage.unreferencedCount > 0 ? (
          <>
            <p>
              {storage.unreferencedCount === 1
                ? `1 stored file (${bytes(storage.unreferencedBytes)}) belongs to no version, usually because its project was deleted. Removing it can't affect any document.`
                : `${storage.unreferencedCount} stored files (${bytes(storage.unreferencedBytes)}) belong to no version, usually because their project was deleted. Removing them can't affect any document.`}
            </p>
            <Button variant="danger" onClick={() => setConfirming(true)}>
              Remove unused files
            </Button>
          </>
        ) : (
          <p className="muted small">Every stored file belongs to a version; nothing to clean up.</p>
        )}
      </section>

      <section className="card card-pad">
        <h2>Semantic search</h2>
        {semantic.enabled ? (
          <>
            <dl className="stats">
              <div>
                <dt>Model</dt>
                <dd>{semantic.model}</dd>
              </div>
              <div>
                <dt>Indexed</dt>
                <dd>
                  {pluralize(semantic.indexed, "document")} <span className="muted small">in {pluralize(semantic.chunks, "passage")}</span>
                </dd>
              </div>
              <div>
                <dt>Waiting</dt>
                <dd>{semantic.pending}</dd>
              </div>
            </dl>
            {semantic.lastError ? (
              <p className="error-box">
                {semantic.lastError.message}, last tried <Time iso={semantic.lastError.at} />. Search uses keywords only until it's back; indexing retries on its own.
              </p>
            ) : (
              <p className="muted small">
                Embeddings come from <code>{semantic.server}</code>. New and edited documents are indexed in the background, usually within a few
                seconds.
              </p>
            )}
          </>
        ) : (
          <p className="muted small">
            Off. Search matches keywords only. To also find documents by meaning, set <code>EMBEDDINGS_URL</code> to an Ollama server (see the README).
          </p>
        )}
      </section>

      <section className="card card-pad">
        <h2>Reading text from files</h2>
        <p className="muted small">
          Search finds PDFs, Office files, images and recordings by the text inside them. It's read in the background after each upload.
        </p>
        <dl className="stats">
          <div>
            <dt>PDFs</dt>
            <dd>{yes(text.pdf, "Needs pdftotext (poppler-utils)")}</dd>
          </div>
          <div>
            <dt>Scans and images (OCR)</dt>
            <dd>{yes(text.ocr, "Needs Tesseract")}</dd>
          </div>
          <div>
            <dt>Word, Excel, PowerPoint</dt>
            <dd>{yes(true, "")}</dd>
          </div>
          <div>
            <dt>Audio and video</dt>
            <dd>
              {!text.transcription
                ? yes(false, "Off: set TRANSCRIBE_URL")
                : !text.transcription.ffmpeg
                  ? yes(false, "Needs ffmpeg")
                  : <>
                      <Badge tone="ok">On</Badge> <span className="muted small">{text.transcription.server}</span>
                    </>}
            </dd>
          </div>
        </dl>
        <dl className="stats">
          <div>
            <dt>Read</dt>
            <dd>{pluralize(text.done, "file")}</dd>
          </div>
          <div>
            <dt>In progress</dt>
            <dd>{text.pending}</dd>
          </div>
          <div>
            <dt>Couldn't read</dt>
            <dd>{text.failed}</dd>
          </div>
          {text.waiting > 0 && (
            <div>
              <dt>Waiting for a tool</dt>
              <dd>{text.waiting}</dd>
            </div>
          )}
        </dl>
        {text.lastError && (
          <p className="error-box">
            Transcription paused: {text.lastError.message}, last tried <Time iso={text.lastError.at} />. It retries on its own.
          </p>
        )}
      </section>

      <section className="card card-pad">
        <h2>Summaries</h2>
        <p className="muted small">
          Summaries of what documents say and descriptions of what images and videos show. The local model writes them in the
          background; people can also ask their own Claude, with an API key in Settings or through the MCP connector.
        </p>
        <dl className="stats">
          <div>
            <dt>Local model</dt>
            <dd>
              {summaries.local ? (
                <>
                  <Badge tone="ok">On</Badge>{" "}
                  <span className="muted small">
                    {summaries.local.model}
                    {summaries.local.visionModel !== summaries.local.model && ` and ${summaries.local.visionModel}`} at{" "}
                    {summaries.local.server}
                  </span>
                </>
              ) : (
                yes(false, "Off: set LLM_URL")
              )}
            </dd>
          </div>
          <div>
            <dt>Written</dt>
            <dd>{summaries.done}</dd>
          </div>
          <div>
            <dt>{summaries.local ? "Waiting" : "Without a summary"}</dt>
            <dd>{summaries.waiting}</dd>
          </div>
          <div>
            <dt>Being written</dt>
            <dd>{summaries.running}</dd>
          </div>
          <div>
            <dt>Failed</dt>
            <dd>{summaries.failed}</dd>
          </div>
        </dl>
        {summaries.lastError && (
          <p className="error-box">
            Summaries paused: {summaries.lastError.message}, last tried <Time iso={summaries.lastError.at} />. It
            retries on its own.
          </p>
        )}
      </section>

      <section className="card card-pad">
        <h2>About</h2>
        <dl className="stats">
          <div>
            <dt>App</dt>
            <dd>{app.version}</dd>
          </div>
          <div>
            <dt>Node.js</dt>
            <dd>{app.node}</dd>
          </div>
          <div>
            <dt>SQLite · schema</dt>
            <dd>
              {app.sqlite} · v{app.schemaVersion}
            </dd>
          </div>
          <div>
            <dt>Up for</dt>
            <dd>{uptime(app.uptimeSeconds)}</dd>
          </div>
        </dl>
        <p className="muted small">
          Data directory: <code>{app.dataDir}</code>
        </p>
      </section>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => cleanup.mutate()}
        title="Remove unused files?"
        confirmLabel={`Remove ${pluralize(storage.unreferencedCount, "file")}`}
        busy={cleanup.isPending}
        error={cleanup.error}
      >
        <p>
          This permanently deletes {bytes(storage.unreferencedBytes)} of files that no document version uses. Backups you've already taken keep their copies.
        </p>
      </ConfirmDialog>
    </div>
  );
}

type Tab = "users" | "invites" | "audit" | "system";

export function AdminPage() {
  const { data: me } = useMe();
  const [params, setParams] = useSearchParams();
  if (me && me.user.role !== "admin") return <Navigate to="/" replace />;
  const tab = (params.get("tab") ?? "users") as Tab;
  return (
    <div className="page">
      <PageHeader title="Admin">
        <p className="muted">Manage who can use this workspace, review what changed, and take backups.</p>
      </PageHeader>
      <Tabs
        label="Admin sections"
        value={tab}
        onChange={(t) => setParams(t === "users" ? {} : { tab: t })}
        tabs={[
          { id: "users", label: "Users" },
          { id: "invites", label: "Invites" },
          { id: "audit", label: "Audit log" },
          { id: "system", label: "System" },
        ]}
      />
      <div className="tab-panel">
        {tab === "users" && <UsersTab />}
        {tab === "invites" && <InvitesTab />}
        {tab === "audit" && <AuditTab />}
        {tab === "system" && <SystemTab />}
      </div>
    </div>
  );
}
