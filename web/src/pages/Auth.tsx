import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router";
import { api, ssoStartUrl, type User } from "../api";
import { Button, ErrorBox, Field, Spinner } from "../components/ui";
import { useAuthStatus, useMe } from "../queries";

export function AuthCard({ title, intro, children }: { title: string; intro?: string; children: React.ReactNode }) {
  return (
    <main className="auth-page">
      <div className="auth-card">
        <div className="brand brand-lg">
          <span className="brand-mark" aria-hidden />
          Project Documents Library
        </div>
        <h1>{title}</h1>
        {intro && <p className="muted">{intro}</p>}
        {children}
      </div>
    </main>
  );
}

/** The single sign-on button, with an "or" rule above the password form it sits on. */
function SsoButton({ label, params }: { label: string; params: Parameters<typeof ssoStartUrl>[0] }) {
  return (
    <>
      <a className="btn btn-secondary btn-block" href={ssoStartUrl(params)}>
        {label}
      </a>
      <div className="auth-or">or</div>
    </>
  );
}

/** Where to go after signing in: the page that sent the user to sign in, else home. */
function useReturnTo(): string {
  const from = (useLocation().state as { from?: string } | null)?.from;
  // Only same-app paths: never "//evil.example", which browsers treat as another host.
  return from && from.startsWith("/") && !from.startsWith("//") ? from : "/";
}

function useSignedIn() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const returnTo = useReturnTo();
  return async () => {
    // Load the signed-in user before leaving, or the auth guard on the next page
    // still sees "signed out" and bounces back here, losing the return path.
    await qc.refetchQueries({ queryKey: ["me"] });
    void qc.invalidateQueries();
    navigate(returnTo, { replace: true });
  };
}

export function LoginPage() {
  const me = useMe();
  const status = useAuthStatus();
  const done = useSignedIn();
  const returnTo = useReturnTo();
  const ssoError = useSearchParams()[0].get("sso_error");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const login = useMutation({
    mutationFn: () => api.post<{ user: User }>("/auth/login", { email, password }),
    onSuccess: done,
  });

  if (me.data) return <Navigate to={returnTo} replace />;
  if (status.data?.needsSetup) return <Navigate to="/setup" replace />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate();
  };
  return (
    <AuthCard title="Sign in">
      <ErrorBox error={ssoError} />
      {status.data?.sso && <SsoButton label={`Sign in with ${status.data.sso.name}`} params={{ returnTo }} />}
      <form className="form" onSubmit={submit}>
        <Field label="Email">
          {(id) => <input id={id} className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}
        </Field>
        <Field label="Password">
          {(id) => <input id={id} className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
        <ErrorBox error={login.error} />
        <Button variant="primary" type="submit" busy={login.isPending} className="btn-block">
          Sign in
        </Button>
      </form>
      {status.data?.email && (
        <p className="small">
          <Link to="/forgot">Forgot your password?</Link>
        </p>
      )}
      <p className="muted small">New here? Ask a workspace admin for an invite link.</p>
    </AuthCard>
  );
}

function RegisterForm({ inviteToken, submitLabel }: { inviteToken?: string; submitLabel: string }) {
  const done = useSignedIn();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const register = useMutation({
    mutationFn: () => api.post<{ user: User }>("/auth/register", { name, email, password, ...(inviteToken ? { inviteToken } : {}) }),
    onSuccess: done,
  });
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        register.mutate();
      }}
    >
      <Field label="Name">
        {(id) => <input id={id} className="input" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} autoFocus />}
      </Field>
      <Field label="Email">
        {(id) => <input id={id} className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />}
      </Field>
      <Field label="Password" hint="At least 8 characters.">
        {(id) => <input id={id} className="input" type="password" autoComplete="new-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />}
      </Field>
      <ErrorBox error={register.error} />
      <Button variant="primary" type="submit" busy={register.isPending} className="btn-block">
        {submitLabel}
      </Button>
    </form>
  );
}

export function SetupPage() {
  const status = useAuthStatus();
  if (status.isPending) return <Spinner />;
  if (!status.data?.needsSetup) return <Navigate to="/login" replace />;
  return (
    <AuthCard title="Set up your workspace" intro="Create the first account. It becomes the workspace admin, who invites everyone else.">
      {status.data.sso && <SsoButton label={`Continue with ${status.data.sso.name}`} params={{}} />}
      <RegisterForm submitLabel="Create admin account" />
    </AuthCard>
  );
}

export function RegisterPage() {
  const [params] = useSearchParams();
  const status = useAuthStatus();
  const invite = params.get("invite");
  if (!invite) {
    return (
      <AuthCard title="Invite needed" intro="Joining this workspace needs an invite link from an admin.">
        <Link to="/login">Back to sign in</Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Join the workspace" intro="You've been invited. Create your account to continue.">
      {status.data?.sso && <SsoButton label={`Continue with ${status.data.sso.name}`} params={{ invite }} />}
      <RegisterForm inviteToken={invite} submitLabel="Create account" />
    </AuthCard>
  );
}

/** Asks for a link to set a new password. Says the same thing whether or not the address has an account. */
export function ForgotPage() {
  const [email, setEmail] = useState("");
  const ask = useMutation({ mutationFn: () => api.post("/auth/forgot", { email }) });
  return (
    <AuthCard title="Forgot your password?" intro="Enter your account's email address and we'll send a link to choose a new password.">
      {ask.isSuccess ? (
        <p role="status">If {email} has an account here, a link is on its way. It works for an hour.</p>
      ) : (
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            ask.mutate();
          }}
        >
          <Field label="Email">
            {(id) => <input id={id} className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}
          </Field>
          <ErrorBox error={ask.error} />
          <Button variant="primary" type="submit" busy={ask.isPending} className="btn-block">
            Send the link
          </Button>
        </form>
      )}
      <Link to="/login">Back to sign in</Link>
    </AuthCard>
  );
}

/** Where a mailed reset link lands: choose the new password. */
export function ResetPage() {
  const token = useSearchParams()[0].get("token") ?? "";
  const [password, setPassword] = useState("");
  const reset = useMutation({ mutationFn: () => api.post("/auth/reset", { token, password }) });
  return (
    <AuthCard title="Choose a new password">
      {reset.isSuccess ? (
        <p role="status">Your password is changed, and you were signed out everywhere else.</p>
      ) : (
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            reset.mutate();
          }}
        >
          <Field label="New password" hint="At least 8 characters.">
            {(id) => <input id={id} className="input" type="password" autoComplete="new-password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />}
          </Field>
          <ErrorBox error={reset.error} />
          <Button variant="primary" type="submit" busy={reset.isPending} className="btn-block">
            Set password
          </Button>
        </form>
      )}
      <Link to="/login">{reset.isSuccess ? "Sign in" : "Back to sign in"}</Link>
    </AuthCard>
  );
}
