import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api } from "../api";
import { Button, ErrorBox, Spinner } from "../components/ui";
import { useMe } from "../queries";
import { AuthCard } from "./Auth";

interface Consent {
  client: { name: string; redirectHost: string; registeredAt: string };
  readOnlyRequested: boolean;
}
type Described = Consent | { redirectTo: string };

/**
 * The OAuth consent screen. An MCP client (e.g. the claude.ai connector) sends the
 * browser here; the user approves or declines, and is sent back to the client.
 */
export function OAuthAuthorizePage() {
  const [search] = useSearchParams();
  const params = Object.fromEntries(search);
  const { data: me } = useMe();
  const [readOnly, setReadOnly] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const described = useQuery({
    queryKey: ["oauth-authorize", search.toString()],
    queryFn: () => api.get<Described>(`/oauth/authorize?${search}`),
    retry: false,
    staleTime: Infinity,
  });
  const decide = useMutation({
    mutationFn: (approve: boolean) => api.post<{ redirectTo: string }>("/oauth/authorize", { params, approve, readOnly }),
    onSuccess: ({ redirectTo }) => {
      setLeaving(true);
      window.location.assign(redirectTo);
    },
  });

  // Invalid requests that can safely go back to the app are returned to it immediately.
  const bounce = described.data && "redirectTo" in described.data ? described.data.redirectTo : null;
  useEffect(() => {
    if (bounce) window.location.replace(bounce);
  }, [bounce]);

  if (described.isPending || bounce) return <AuthCard title="Connecting…"><Spinner /></AuthCard>;
  if (described.isError) {
    return (
      <AuthCard title="Can't connect this app">
        <ErrorBox error={described.error} />
        <Link to="/">Go to your projects</Link>
      </AuthCard>
    );
  }
  if (leaving) {
    return (
      <AuthCard title="Returning to the app…">
        <p className="muted">You can close this tab if it doesn't move on by itself.</p>
      </AuthCard>
    );
  }

  const { client, readOnlyRequested } = described.data as Consent;
  const effectiveReadOnly = readOnly || readOnlyRequested;
  return (
    <AuthCard title={`Connect ${client.name}?`}>
      <p>
        <strong>{client.name}</strong> wants to use your Project Documents Library account
        {me ? (
          <>
            {" "}
            (<span className="muted">{me.user.email}</span>)
          </>
        ) : null}
        . It will be able to:
      </p>
      <ul className="consent-list">
        <li>Search and read documents in every project you can see</li>
        {!effectiveReadOnly && <li>Save documents and new versions, create projects and tag documents, as you</li>}
      </ul>
      <label className="checkbox">
        <input type="checkbox" checked={effectiveReadOnly} disabled={readOnlyRequested} onChange={(e) => setReadOnly(e.target.checked)} />
        {readOnlyRequested ? "Read-only access (requested by the app)" : "Read-only access"}
      </label>
      <p className="muted small">
        After you decide, you'll be sent to <strong>{client.redirectHost}</strong>. Only continue if that's the app you're connecting. You can disconnect it
        any time in Settings.
      </p>
      <ErrorBox error={decide.error} />
      <div className="form-actions">
        <Button variant="primary" busy={decide.isPending && decide.variables} onClick={() => decide.mutate(true)}>
          Allow
        </Button>
        <Button busy={decide.isPending && !decide.variables} onClick={() => decide.mutate(false)}>
          Cancel
        </Button>
      </div>
    </AuthCard>
  );
}
