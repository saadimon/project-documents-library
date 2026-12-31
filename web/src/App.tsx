import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, NavLink, Outlet, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router";
import { api } from "./api";
import { ActivityToasts } from "./components/ActivityToasts";
import { Button, Spinner } from "./components/ui";
import { useLiveUpdates } from "./live";
import { useAuthStatus, useMe } from "./queries";
import { AdminPage } from "./pages/Admin";
import { DocumentPage } from "./pages/Document";
import { LoginPage, RegisterPage, SetupPage } from "./pages/Auth";
import { HomePage } from "./pages/Home";
import { ProjectPage } from "./pages/Project";
import { SearchPage } from "./pages/Search";
import { SettingsPage } from "./pages/Settings";
import { TagsPage } from "./pages/Tags";
import { OAuthAuthorizePage } from "./pages/OAuthAuthorize";

function RequireAuth() {
  const me = useMe();
  const status = useAuthStatus();
  const location = useLocation();
  if (me.isPending || (me.data === null && status.isPending)) return <Spinner />;
  if (me.isError) return <p className="error-box page-error">{(me.error as Error).message}</p>;
  if (!me.data) {
    return <Navigate to={status.data?.needsSetup ? "/setup" : "/login"} replace state={{ from: location.pathname + location.search }} />;
  }
  return <Outlet />;
}

function HeaderSearch() {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const onSearchPage = location.pathname === "/search";
  const [q, setQ] = useState(onSearchPage ? (params.get("q") ?? "") : "");
  useEffect(() => {
    if (onSearchPage) setQ(params.get("q") ?? "");
  }, [onSearchPage, params]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next = new URLSearchParams(onSearchPage ? params : undefined);
    if (q.trim()) next.set("q", q.trim());
    else next.delete("q");
    navigate(`/search?${next}`);
  };
  return (
    <form className="header-search" role="search" onSubmit={submit}>
      <input className="input" type="search" placeholder="Search documents" aria-label="Search documents" value={q} onChange={(e) => setQ(e.target.value)} />
    </form>
  );
}

function Layout() {
  const { data: me } = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  useLiveUpdates();
  const logout = useMutation({
    mutationFn: () => api.post("/auth/logout"),
    onSettled: () => {
      qc.setQueryData(["me"], null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      navigate("/login");
    },
  });
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden />
          Project Documents Library
        </Link>
        <nav className="topnav" aria-label="Main">
          <NavLink to="/" end>
            Projects
          </NavLink>
          <NavLink to="/search">Search</NavLink>
          <NavLink to="/tags">Tags</NavLink>
          {me?.user.role === "admin" && <NavLink to="/admin">Admin</NavLink>}
        </nav>
        <HeaderSearch />
        <div className="topbar-user">
          <NavLink to="/settings" className="user-link" title={me?.user.email}>
            {me?.user.name}
          </NavLink>
          <Button size="sm" variant="ghost" onClick={() => logout.mutate()} busy={logout.isPending}>
            Sign out
          </Button>
        </div>
      </header>
      <main id="main" className="content">
        <Outlet />
      </main>
      <ActivityToasts />
    </div>
  );
}

function NotFound() {
  return (
    <div className="empty page-error">
      <p className="empty-title">Page not found</p>
      <Link to="/">Go to projects</Link>
    </div>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/setup" element={<SetupPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route element={<RequireAuth />}>
        <Route path="/oauth/authorize" element={<OAuthAuthorizePage />} />
        <Route element={<Layout />}>
          <Route index element={<HomePage />} />
          <Route path="/p/:project" element={<ProjectPage />} />
          <Route path="/p/:project/d/:document" element={<DocumentPage />} />
          <Route path="/search" element={<SearchPage />} />
          <Route path="/tags" element={<TagsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/admin" element={<AdminPage />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Route>
    </Routes>
  );
}
