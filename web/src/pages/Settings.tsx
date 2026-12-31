import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import { api, ssoStartUrl, type ApiToken, type ClaudeModel, type ClaudeSettings, type Connection, type ProviderSettings } from "../api";
import { Badge, Button, ConfirmDialog, CopyButton, ErrorBox, Field, PageHeader, Spinner, Time } from "../components/ui";
import { useAuthStatus, useClaudeModels, useConnections, useMe, useTokens } from "../queries";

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
  const qc = useQueryClient();
  const { data: me } = useMe();
  const status = useAuthStatus();
  const hasPassword = me?.hasPassword ?? true;
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  // Decided on success: refreshing "me" flips hasPassword right after a first password is set.
  const [done, setDone] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: () => api.post("/auth/password", { currentPassword: current, newPassword: next }),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setDone(hasPassword ? "Password changed" : "Password set");
      void qc.invalidateQueries({ queryKey: ["me"] });
    },
  });
  return (
    <form
      className="form card card-pad"
      onSubmit={(e) => {
        e.preventDefault();
        setDone(null);
        change.mutate();
      }}
    >
      <h2>Password</h2>
      {hasPassword ? (
        <Field label="Current password">
          {(id) => <input id={id} className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />}
        </Field>
      ) : (
        <p className="muted small">
          You sign in with {status.data?.sso?.name ?? "single sign-on"}. Set a password to also sign in without it, for example while the provider
          is down.
        </p>
      )}
      <Field label="New password" hint="At least 8 characters. Changing it signs you out everywhere else.">
        {(id) => <input id={id} className="input" type="password" autoComplete="new-password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} required />}
      </Field>
      <ErrorBox error={change.error} />
      <div className="form-actions">
        {done && <span className="muted small">{done}</span>}
        <Button type="submit" variant="primary" busy={change.isPending}>
          {hasPassword ? "Change password" : "Set password"}
        </Button>
      </div>
    </form>
  );
}

/** The connection to the single sign-on provider, when one is configured. */
function SingleSignOn({ name }: { name: string }) {
  const qc = useQueryClient();
  const { data: me } = useMe();
  const [params] = useSearchParams();
  const disconnect = useMutation({
    mutationFn: () => api.delete("/auth/oidc/identity"),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["me"] }),
  });
  const sso = me?.sso;
  return (
    <section className="card card-pad form">
      <h2>Single sign-on</h2>
      <ErrorBox error={params.get("sso_error")} />
      {sso ? (
        <>
          <p>
            Connected to {name}
            {sso.email && <> as <strong>{sso.email}</strong></>}. You can sign in with {name} instead of your password.
          </p>
          <ErrorBox error={disconnect.error} />
          <div className="form-actions">
            {params.get("sso") === "connected" && <span className="muted small">Connected</span>}
            <Button onClick={() => disconnect.mutate()} busy={disconnect.isPending} disabled={!me?.hasPassword} title={me?.hasPassword ? undefined : "Set a password first"}>
              Disconnect
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">Connect your {name} account to sign in with it instead of your password.</p>
          <div className="form-actions">
            <a className="btn btn-secondary" href={ssoStartUrl({ mode: "link" })}>
              Connect {name}
            </a>
          </div>
        </>
      )}
    </section>
  );
}

/** The person's own Claude API key, used for the summaries and autofill they ask for. */
function Claude({ settings }: { settings: ClaudeSettings }) {
  const qc = useQueryClient();
  const [apiKey, setApiKey] = useState("");
  const current = settings.configured ? settings.model : "";
  // With a key saved, the field shows only on request, so nothing gets filled into it unnoticed.
  const [replacing, setReplacing] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const model = picked ?? current;
  /** Models ticked for the run menu; null follows what is saved. */
  const [ticked, setTicked] = useState<string[] | null>(null);
  const saved = settings.configured ? settings.menuModels : [];
  const menu = ticked ?? saved;
  const menuChanged = [...menu].sort().join() !== [...saved].sort().join();
  const models = useClaudeModels(settings.configured && settings.usable ? settings.hint : null);
  // The saved model stays listed while the others load, and after Anthropic stops offering it.
  const options = models.data ?? [];
  const groups = new Map<string, ClaudeModel[]>();
  for (const m of options) {
    const family = m.line ? m.line[0]!.toUpperCase() + m.line.slice(1) : "Other";
    groups.set(family, [...(groups.get(family) ?? []), m]);
  }
  const [removing, setRemoving] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["me"] });
  const save = useMutation({
    mutationFn: () => api.put("/auth/me/claude", {
        ...(model !== current ? { model } : {}),
        ...(menuChanged ? { menuModels: menu } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      }),
    onSuccess: () => {
      setApiKey("");
      setPicked(null);
      setTicked(null);
      setReplacing(false);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete("/auth/me/claude"),
    onSuccess: () => {
      setRemoving(false);
      refresh();
    },
  });
  const changed = apiKey.trim() !== "" || model !== current || menuChanged;
  return (
    <form
      className="card card-pad form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h2>Claude</h2>
      <p className="muted">
        Add an API key from the{" "}
        <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener noreferrer">
          Claude Console
        </a>{" "}
        to have Claude summarize documents and fill in the new-document form for you. It's used only for what you ask, and
        billed to that Console account; a claude.ai subscription can't be used here. Your Claude can also summarize
        documents through the MCP connector, with no key.
      </p>
      {settings.configured && (
        <p>
          Key ending in <code>{settings.hint}</code>, added <Time iso={settings.updatedAt} />.
          {!settings.usable && <strong> It can't be read since the server's secret key changed: enter it again.</strong>}
        </p>
      )}
      {(!settings.configured || !settings.usable || replacing) && (
        <Field label={settings.configured ? "New key" : "API key"} hint="Stored encrypted. It's never shown again, not even to admins.">
          {(id) => (
            // Masked text, not type="password": browsers fill saved logins into those, whatever autoComplete says.
            <input
              id={id}
              className="input input-masked"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-ant-…"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              required={!settings.configured}
            />
          )}
        </Field>
      )}
      {settings.configured && settings.usable ? (
        <Field
          label="Model"
          hint={
            <>
              Most capable first, straight from Anthropic. Haiku is plenty for summaries and the cheapest; compare{" "}
              <a href="https://claude.com/pricing#api" target="_blank" rel="noopener noreferrer">
                prices
              </a>{" "}
              before picking another.
            </>
          }
        >
          {(id) => (
            <select id={id} className="input" value={model} onChange={(e) => setPicked(e.target.value)}>
              {!options.some((m) => m.id === current) && <option value={current}>{current}</option>}
              {[...groups].map(([family, list]) => (
                <optgroup key={family} label={family}>
                  {list.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      {settings.configured && settings.usable && options.length > 1 && (
        <Field
          label="Other models to offer"
          hint="An arrow beside the Claude buttons for summaries and tasks runs them once on one of these. Tick none to hide the arrow."
        >
          {(id) => (
            <fieldset id={id} className="model-choices" aria-label="Other models to offer">
              {options
                .filter((m) => m.id !== model)
                .map((m) => (
                  <label key={m.id} className="checkbox">
                    <input
                      type="checkbox"
                      checked={menu.includes(m.id)}
                      onChange={(e) => setTicked(e.target.checked ? [...menu, m.id] : menu.filter((id) => id !== m.id))}
                    />
                    {m.name}
                  </label>
                ))}
            </fieldset>
          )}
        </Field>
      )}
      {settings.configured && settings.usable ? null : (
        <p className="muted">You start on Claude Haiku, the cheapest, and can choose another model once the key is saved.</p>
      )}
      <ErrorBox error={save.error ?? remove.error ?? models.error} />
      <div className="form-actions">
        {settings.configured && (
          <Button variant="ghost" onClick={() => setRemoving(true)}>
            Remove key
          </Button>
        )}
        {settings.configured && settings.usable && (
          <Button
            variant="ghost"
            onClick={() => {
              setApiKey("");
              setReplacing(!replacing);
            }}
          >
            {replacing ? "Keep current key" : "Replace key"}
          </Button>
        )}
        <Button type="submit" variant="primary" busy={save.isPending} disabled={!changed}>
          {settings.configured ? "Save" : "Check and save key"}
        </Button>
      </div>
      <ConfirmDialog
        open={removing}
        title="Remove your Claude API key?"
        confirmLabel="Remove"
        danger
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onClose={() => setRemoving(false)}
      >
        Summaries you ask for will use the server's local model, if it has one.
      </ConfirmDialog>
    </form>
  );
}

/** One provider's key: add it, change its model, or remove it. */
function ProviderKey({ provider: p, onDone }: { provider: ProviderSettings; onDone: () => void }) {
  const qc = useQueryClient();
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState(p.key?.model ?? "");
  /** What the key can use, once asked; empty when the provider has no list to give. */
  const [models, setModels] = useState<string[] | null>(null);
  const path = `/auth/me/providers/${p.id}`;
  const refresh = () => void qc.invalidateQueries({ queryKey: ["me"] });
  const look = useMutation({
    mutationFn: () => api.post<{ models: string[] }>(`${path}/models`, apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    onSuccess: (r) => {
      setModels(r.models);
      if (r.models.length && !r.models.includes(model)) setModel("");
    },
  });
  const save = useMutation({
    mutationFn: () => api.put(path, { model, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }),
    onSuccess: () => {
      refresh();
      onDone();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.delete(path),
    onSuccess: () => {
      refresh();
      onDone();
    },
  });
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (models) save.mutate();
        else look.mutate();
      }}
    >
      <Field label={`${p.name} API key`} hint={p.key ? `Saved key ends in ${p.key.hint}. Leave empty to keep it.` : "Stored encrypted and never shown again."}>
        {(id) => (
          <input
            id={id}
            className="input"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              setModels(null);
            }}
            required={!p.key}
          />
        )}
      </Field>
      {models && (
        <Field label="Model" hint={models.length ? undefined : `${p.name} doesn't list models for this key. Type the model's id as its documentation gives it.`}>
          {(id) =>
            models.length ? (
              <select id={id} className="input" value={model} onChange={(e) => setModel(e.target.value)} required>
                <option value="">Choose a model</option>
                {models.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            ) : (
              <input id={id} className="input" maxLength={100} value={model} onChange={(e) => setModel(e.target.value)} required />
            )
          }
        </Field>
      )}
      <ErrorBox error={look.error ?? save.error ?? remove.error} />
      <div className="form-actions">
        {p.key && (
          <Button variant="ghost" className="danger-text" onClick={() => remove.mutate()} busy={remove.isPending}>
            Remove key
          </Button>
        )}
        <Button onClick={onDone}>Cancel</Button>
        <Button type="submit" variant="primary" busy={look.isPending || save.isPending}>
          {models ? "Save" : "Find models"}
        </Button>
      </div>
    </form>
  );
}

/** The person's own keys for model providers other than Claude, used only for what they ask. */
function Providers({ providers }: { providers: ProviderSettings[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState("");
  const saved = providers.filter((p) => p.key);
  const open = providers.find((p) => p.id === editing);
  return (
    <section className="card card-pad stack">
      <h2>Other AI providers</h2>
      <p className="muted">
        Add your own API key for OpenAI, Gemini, DeepSeek, Qwen, GLM, Kimi, Doubao or MiniMax to summarize documents, find tasks and fill in the
        new-document form with their models. A key is used only for what you ask and billed to your account there. Pictures and video need a model that can
        see images.
      </p>
      {saved.map((p) => (
        <div key={p.id} className="form-actions">
          <span>
            <strong>{p.name}</strong> <span className="muted">· {p.key!.model} · key ends in {p.key!.hint}</span>
            {!p.key!.usable && <span className="danger-text"> · can't be read any more: enter it again</span>}
          </span>
          <Button size="sm" onClick={() => setEditing(p.id)} disabled={editing === p.id}>
            Change
          </Button>
        </div>
      ))}
      {open ? (
        <ProviderKey key={open.id} provider={open} onDone={() => setEditing(null)} />
      ) : (
        <div className="form-actions">
          <select className="input" aria-label="Provider" value={adding} onChange={(e) => setAdding(e.target.value)}>
            <option value="">Choose a provider</option>
            {providers
              .filter((p) => !p.key)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
          <Button
            disabled={!adding}
            onClick={() => {
              setEditing(adding);
              setAdding("");
            }}
          >
            Add key
          </Button>
        </div>
      )}
    </section>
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
        Tokens let scripts, the CLI and AI assistants (through the MCP server) act as you. Send them as <code>Authorization: Bearer …</code>. A read-only token can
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
          <pre className="code-view code-snippet">{`claude mcp add --transport http documents ${location.origin}/mcp --header "Authorization: Bearer ${created.token}"`}</pre>
          <p className="muted small">Or use the CLI or the API:</p>
          <pre className="code-view code-snippet">{`echo ${created.token} | pdl login --url ${location.origin}\ncurl -H "Authorization: Bearer ${created.token}" ${location.origin}/api/projects`}</pre>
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

function ConnectedApps() {
  const connections = useConnections();
  const qc = useQueryClient();
  const [revoking, setRevoking] = useState<Connection | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/oauth/connections/${id}`),
    onSuccess: () => {
      setRevoking(null);
      void qc.invalidateQueries({ queryKey: ["connections"] });
    },
  });
  return (
    <section className="card card-pad">
      <h2>Connected apps</h2>
      <p className="muted">
        Apps you signed in to through OAuth, such as the Claude connector. They reach your documents only through the MCP server at{" "}
        <code>{location.origin}/mcp</code>.
      </p>
      {connections.isPending ? (
        <Spinner />
      ) : connections.isError ? (
        <ErrorBox error={connections.error} />
      ) : connections.data.length === 0 ? (
        <p className="muted small">No connected apps. Add this server as a custom connector in Claude, using the URL above.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>App</th>
                <th>Returns to</th>
                <th>Access</th>
                <th>Last used</th>
                <th>Connected</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {connections.data.map((a) => (
                <tr key={a.id}>
                  <td>{a.name}</td>
                  <td className="muted">{a.redirectHost}</td>
                  <td>{a.readOnly ? <Badge>Read-only</Badge> : <Badge tone="info">Full</Badge>}</td>
                  <td className="muted">{a.lastUsedAt ? <Time iso={a.lastUsedAt} /> : "Never"}</td>
                  <td className="muted">
                    <Time iso={a.createdAt} />
                  </td>
                  <td className="actions">
                    <Button size="sm" variant="ghost" className="danger-text" onClick={() => setRevoking(a)}>
                      Disconnect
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
        title="Disconnect app?"
        confirmLabel="Disconnect"
        busy={revoke.isPending}
        error={revoke.error}
      >
        <p>
          <strong>{revoking?.name}</strong> loses access immediately. To use it again, connect it again from the app.
        </p>
      </ConfirmDialog>
    </section>
  );
}

export function SettingsPage() {
  const { data: me } = useMe();
  const status = useAuthStatus();
  if (!me) return <Spinner />;
  return (
    <div className="page page-narrow">
      <PageHeader title="Settings" />
      <div className="stack">
        <Profile />
        {me.via === "session" && <Password />}
        {me.via === "session" && status.data?.sso && <SingleSignOn name={status.data.sso.name} />}
        {me.via === "session" && <Claude settings={me.claude} />}
        {me.via === "session" && <Providers providers={me.providers} />}
        {me.via === "session" && <Tokens />}
        {me.via === "session" && <ConnectedApps />}
      </div>
    </div>
  );
}
