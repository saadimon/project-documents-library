import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router";
import { api, type Invite, type Role, type User } from "../api";
import { Badge, Button, CopyButton, Empty, ErrorBox, PageHeader, Spinner, Tabs, Time } from "../components/ui";
import { dateTime } from "../format";
import { useAudit, useInvites, useMe, useUsers } from "../queries";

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
      <p className="muted small">Disabling someone signs them out and stops their API tokens. Their artifacts stay.</p>
    </>
  );
}

function InvitesTab() {
  const invites = useInvites();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [created, setCreated] = useState<(Invite & { url: string }) | null>(null);
  const create = useMutation({
    mutationFn: () => api.post<Invite & { url: string; token: string }>("/admin/invites", { role, ...(email.trim() ? { email: email.trim() } : {}) }),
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
            <strong>Send this link{created.email ? ` to ${created.email}` : ""}.</strong> It works once and expires {dateTime(created.expiresAt)}. It won't be
            shown again.
          </p>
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

type Tab = "users" | "invites" | "audit";

export function AdminPage() {
  const { data: me } = useMe();
  const [params, setParams] = useSearchParams();
  if (me && me.user.role !== "admin") return <Navigate to="/" replace />;
  const tab = (params.get("tab") ?? "users") as Tab;
  return (
    <div className="page">
      <PageHeader title="Admin">
        <p className="muted">Manage who can use this workspace and review what changed.</p>
      </PageHeader>
      <Tabs
        label="Admin sections"
        value={tab}
        onChange={(t) => setParams(t === "users" ? {} : { tab: t })}
        tabs={[
          { id: "users", label: "Users" },
          { id: "invites", label: "Invites" },
          { id: "audit", label: "Audit log" },
        ]}
      />
      <div className="tab-panel">
        {tab === "users" && <UsersTab />}
        {tab === "invites" && <InvitesTab />}
        {tab === "audit" && <AuditTab />}
      </div>
    </div>
  );
}
