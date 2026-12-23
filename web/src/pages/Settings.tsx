import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { api, type ApiToken } from "../api";
import { Badge, Button, ConfirmDialog, CopyButton, ErrorBox, Field, PageHeader, Spinner, Time } from "../components/ui";
import { useMe, useTokens } from "../queries";

function Profile() {
  const { data: me } = useMe();
  const qc = useQueryClient();
  const [name, setName] = useState(me?.user.name ?? "");
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: () => api.patch("/auth/me", { name }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["me"] });
      setSaved(true);
    },
  });
  return (
    <form
      className="form card card-pad"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        save.mutate();
      }}
    >
      <h2>Profile</h2>
      <Field label="Name">{(id) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} required />}</Field>
      <Field label="Email" hint="Ask an admin if this needs to change.">
        {(id) => <input id={id} className="input" value={me?.user.email ?? ""} disabled />}
      </Field>
      <ErrorBox error={save.error} />
      <div className="form-actions">
        {saved && <span className="muted small">Saved</span>}
        <Button type="submit" variant="primary" busy={save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

function Password() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [done, setDone] = useState(false);
  const change = useMutation({
    mutationFn: () => api.post("/auth/password", { currentPassword: current, newPassword: next }),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setDone(true);
    },
  });
  return (
    <form
      className="form card card-pad"
      onSubmit={(e) => {
        e.preventDefault();
        setDone(false);
        change.mutate();
      }}
    >
      <h2>Password</h2>
      <Field label="Current password">
        {(id) => <input id={id} className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />}
      </Field>
      <Field label="New password" hint="At least 8 characters. Changing it signs you out everywhere else.">
        {(id) => <input id={id} className="input" type="password" autoComplete="new-password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} required />}
      </Field>
      <ErrorBox error={change.error} />
      <div className="form-actions">
        {done && <span className="muted small">Password changed</span>}
        <Button type="submit" variant="primary" busy={change.isPending}>
          Change password
        </Button>
      </div>
    </form>
  );
}

function Tokens() {
  const qc = useQueryClient();
  const tokens = useTokens();
  const [name, setName] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [created, setCreated] = useState<(ApiToken & { token: string }) | null>(null);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);

  const create = useMutation({
    mutationFn: () => api.post<ApiToken & { token: string }>("/auth/tokens", { name, readOnly }),
    onSuccess: (t) => {
      setCreated(t);
      setName("");
      setReadOnly(false);
      void qc.invalidateQueries({ queryKey: ["tokens"] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/auth/tokens/${id}`),
    onSuccess: () => {
      setRevoking(null);
      void qc.invalidateQueries({ queryKey: ["tokens"] });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };

  return (
    <section className="card card-pad">
      <h2>API tokens</h2>
      <p className="muted">
        Tokens let scripts, the CLI and Claude (through the MCP server) act as you. Send them as <code>Authorization: Bearer …</code>. A read-only token can
        search and read but never change anything.
      </p>

      {created && (
        <div className="callout" role="status">
          <p>
            <strong>Copy your new token now.</strong> It won't be shown again.
          </p>
          <div className="secret">
            <code>{created.token}</code>
            <CopyButton text={created.token} />
          </div>
          <p className="muted small">Connect Claude Code through MCP:</p>
          <pre className="code-view code-snippet">{`claude mcp add --transport http artifacts ${location.origin}/mcp --header "Authorization: Bearer ${created.token}"`}</pre>
          <p className="muted small">Or use the CLI or the API:</p>
          <pre className="code-view code-snippet">{`echo ${created.token} | cac login --url ${location.origin}\ncurl -H "Authorization: Bearer ${created.token}" ${location.origin}/api/projects`}</pre>
          <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
            Done
          </Button>
        </div>
      )}

      <form className="inline-form" onSubmit={submit}>
        <input className="input" placeholder="Token name, e.g. Claude Code on laptop" aria-label="Token name" value={name} onChange={(e) => setName(e.target.value)} required />
        <label className="checkbox">
          <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
          Read-only
        </label>
        <Button type="submit" variant="primary" busy={create.isPending} disabled={!name.trim()}>
          Create token
        </Button>
      </form>
      <ErrorBox error={create.error} />

      {tokens.isPending ? (
        <Spinner />
      ) : tokens.isError ? (
        <ErrorBox error={tokens.error} />
      ) : tokens.data.length === 0 ? (
        <p className="muted small">No tokens yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Token</th>
                <th>Access</th>
                <th>Last used</th>
                <th>Created</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {tokens.data.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td>
                    <code>{t.prefix}…</code>
                  </td>
                  <td>{t.readOnly ? <Badge>Read-only</Badge> : <Badge tone="info">Full</Badge>}</td>
                  <td className="muted">{t.lastUsedAt ? <Time iso={t.lastUsedAt} /> : "Never"}</td>
                  <td className="muted">
                    <Time iso={t.createdAt} />
                  </td>
                  <td className="actions">
                    <Button size="sm" variant="ghost" className="danger-text" onClick={() => setRevoking(t)}>
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        title="Revoke token?"
        confirmLabel="Revoke"
        busy={revoke.isPending}
        error={revoke.error}
      >
        <p>
          Anything using <strong>{revoking?.name}</strong> will stop working immediately.
        </p>
      </ConfirmDialog>
    </section>
  );
}

export function SettingsPage() {
  const { data: me } = useMe();
  if (!me) return <Spinner />;
  return (
    <div className="page page-narrow">
      <PageHeader title="Settings" />
      <div className="stack">
        <Profile />
        {me.via === "session" && <Password />}
        {me.via === "session" && <Tokens />}
      </div>
    </div>
  );
}
