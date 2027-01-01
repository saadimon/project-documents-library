import { useInfiniteQuery, useQuery, type QueryClient } from "@tanstack/react-query";
import {
  api,
  ApiError,
  fetchContent,
  paths,
  qs,
  type ApiToken,
  type DocumentComment,
  type DocumentDetail,
  type DocumentType,
  type AuditEntry,
  type AuthStatus,
  type ClaudeModel,
  type Connection,
  type Invite,
  type Me,
  type Member,
  type Project,
  type OtherResults,
  type SavedSearch,
  type SearchResult,
  type ShareLink,
  type SystemReport,
  type TagCount,
  type BoardSettings,
  type ProjectBrief,
  type AppNotification,
  type Task,
  type TextResponse,
  type User,
  type Version,
} from "./api";

/** The signed-in user, or null when signed out. */
export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      try {
        return await api.get<Me>("/auth/me");
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 5 * 60_000,
  });
}

/** Models the person's saved Claude key can use, live from Anthropic. `keyHint` is null without a usable key. */
export function useClaudeModels(keyHint: string | null) {
  return useQuery({
    queryKey: ["claude-models", keyHint],
    queryFn: async () => (await api.get<{ models: ClaudeModel[] }>("/auth/me/claude/models")).models,
    enabled: keyHint !== null,
    staleTime: 60 * 60_000,
  });
}

export function useAuthStatus() {
  return useQuery({
    queryKey: ["auth-status"],
    queryFn: () => api.get<AuthStatus>("/auth/status"),
  });
}

export function useProjects(includeArchived = false) {
  return useQuery({
    queryKey: ["projects", includeArchived],
    queryFn: async () => (await api.get<{ projects: Project[] }>(`/projects${qs({ archived: includeArchived })}`)).projects,
  });
}

export function useProject(slug: string) {
  return useQuery({
    queryKey: ["project", slug],
    queryFn: async () => (await api.get<{ project: Project }>(paths.project(slug))).project,
  });
}

export function useMembers(slug: string) {
  return useQuery({
    queryKey: ["members", slug],
    queryFn: async () => (await api.get<{ members: Member[] }>(`${paths.project(slug)}/members`)).members,
  });
}

export function useDirectory() {
  return useQuery({
    queryKey: ["directory"],
    queryFn: async () =>
      (await api.get<{ users: { id: string; email: string; name: string }[] }>("/admin/directory")).users,
  });
}

export function useDocument(project: string, slug: string) {
  return useQuery({
    queryKey: ["document", project, slug],
    queryFn: async () => (await api.get<{ document: DocumentDetail }>(paths.document(project, slug))).document,
  });
}

export function useVersions(project: string, slug: string) {
  return useQuery({
    queryKey: ["versions", project, slug],
    queryFn: async () => (await api.get<{ versions: Version[] }>(`${paths.document(project, slug)}/versions`)).versions,
  });
}

/** Text of one version. Versions are immutable, so this never goes stale. */
export function useContent(project: string, slug: string, version: number | undefined, enabled = true) {
  return useQuery({
    queryKey: ["content", project, slug, version],
    queryFn: () => fetchContent(project, slug, version),
    enabled: enabled && version !== undefined,
    staleTime: Infinity,
  });
}

/** Text read from a binary version. Polls while extraction is still running. */
export function useDocumentText(project: string, slug: string, version: number, enabled: boolean) {
  return useQuery({
    queryKey: ["text", project, slug, version],
    queryFn: () => api.get<TextResponse>(`${paths.document(project, slug)}/text?v=${version}`),
    enabled,
    // While text is being read or a summary written, check back; a local model can take minutes.
    refetchInterval: (q) => {
      const d = q.state.data;
      if (!d) return false;
      if (d.state === "pending" || d.summary.running || d.summary.state === "waiting") return 4000;
      return d.summary.state === "queued" ? 15_000 : false;
    },
  });
}

export function usePreviewLink(project: string, slug: string, version: number | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["preview", project, slug, version],
    queryFn: () =>
      api.get<{ url: string; version: number; expiresAt: string }>(
        `${paths.document(project, slug)}/preview${qs({ v: version })}`,
      ),
    enabled: enabled && version !== undefined,
    // Links last an hour; refresh well before that.
    staleTime: 45 * 60_000,
  });
}

export interface SearchFilters {
  q?: string;
  project?: string;
  tags?: string[];
  type?: DocumentType | "";
  author?: string;
  updatedSince?: string;
  updatedBefore?: string;
  minSize?: number;
  maxSize?: number;
  deleted?: boolean;
  limit?: number;
}

const searchParams = (f: SearchFilters) => ({
  q: f.q?.trim(),
  project: f.project,
  tag: f.tags,
  type: f.type || undefined,
  author: f.author,
  updatedSince: f.updatedSince,
  updatedBefore: f.updatedBefore,
  minSize: f.minSize,
  maxSize: f.maxSize,
});

/** The tasks, comments and summaries matching a search's words, within the same filters. */
export function useOtherResults(f: SearchFilters) {
  const params = searchParams(f);
  return useQuery({
    queryKey: ["search", "other", params],
    queryFn: () => api.get<OtherResults>(`/search/other${qs(params)}`),
    enabled: !!params.q,
  });
}

export function useSearchAuthors() {
  return useQuery({
    queryKey: ["search", "authors"],
    queryFn: async () => (await api.get<{ authors: { id: string; name: string }[] }>("/search/authors")).authors,
    staleTime: 60_000,
  });
}

export function useSavedSearches() {
  return useQuery({
    queryKey: ["searches"],
    queryFn: async () => (await api.get<{ searches: SavedSearch[] }>("/searches")).searches,
  });
}

export function useDocumentSearch(f: SearchFilters, enabled = true) {
  const params = { ...searchParams(f), deleted: f.deleted, limit: f.limit ?? 30 };
  return useInfiniteQuery({
    queryKey: ["search", params],
    queryFn: ({ pageParam }) => api.get<SearchResult>(`/search${qs({ ...params, offset: pageParam || undefined })}`),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextOffset ?? undefined,
    enabled,
  });
}

export function useTags(prefix?: string) {
  return useQuery({
    queryKey: ["tags", prefix ?? ""],
    queryFn: async () => (await api.get<{ tags: TagCount[] }>(`/tags${qs({ prefix })}`)).tags,
    staleTime: 30_000,
  });
}

export function useTokens() {
  return useQuery({
    queryKey: ["tokens"],
    queryFn: async () => (await api.get<{ tokens: ApiToken[] }>("/auth/tokens")).tokens,
  });
}

export function useUsers() {
  return useQuery({
    queryKey: ["users"],
    queryFn: async () => (await api.get<{ users: User[] }>("/admin/users")).users,
  });
}

export function useInvites() {
  return useQuery({
    queryKey: ["invites"],
    queryFn: async () => (await api.get<{ invites: Invite[] }>("/admin/invites")).invites,
  });
}

export function useAudit() {
  return useInfiniteQuery({
    queryKey: ["audit"],
    queryFn: ({ pageParam }) =>
      api.get<{ entries: AuditEntry[]; nextBefore: number | null }>(`/admin/audit${qs({ limit: 50, before: pageParam })}`),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
}

export function useComments(project: string, slug: string) {
  return useQuery({
    queryKey: ["comments", project, slug],
    queryFn: async () => (await api.get<{ comments: DocumentComment[] }>(`${paths.document(project, slug)}/comments`)).comments,
  });
}

/** The person's notifications and how many are unread. Live updates refresh it; the slow poll covers a dropped stream. */
export function useNotifications() {
  return useQuery({
    queryKey: ["notifications"],
    queryFn: () => api.get<{ notifications: AppNotification[]; unread: number }>("/notifications"),
    refetchInterval: 120_000,
  });
}

/** The people a comment on this document can name with "@". */
export function usePeople(project: string, slug: string, enabled: boolean) {
  return useQuery({
    queryKey: ["people", project, slug],
    queryFn: async () => (await api.get<{ people: { id: string; name: string }[] }>(`${paths.document(project, slug)}/people`)).people,
    enabled,
    staleTime: 60_000,
  });
}

/** A document's tasks, or the whole project's. Polls while a model is adding to them. */
export function useTasks(project: string, document?: string) {
  return useQuery({
    queryKey: ["tasks", project, document ?? null],
    queryFn: () => api.get<{ tasks: Task[]; running: string | null }>(`${paths.project(project)}/tasks${qs({ document })}`),
    refetchInterval: (q) => (q.state.data?.running ? 3000 : false),
  });
}

/** The project's brief. Polls while a model is writing it. */
export function useBrief(project: string) {
  return useQuery({
    queryKey: ["brief", project],
    queryFn: () => api.get<ProjectBrief>(`${paths.project(project)}/brief`),
    refetchInterval: (q) => (q.state.data?.running ? 3000 : false),
  });
}

/** What the project's tasks can be sent to: the board it is connected to, if any. */
export function useBoard(project: string) {
  return useQuery({
    queryKey: ["board", project],
    queryFn: () => api.get<BoardSettings>(`${paths.project(project)}/board`),
  });
}

export function useShares(project: string, slug: string, enabled: boolean) {
  return useQuery({
    queryKey: ["shares", project, slug],
    queryFn: async () => (await api.get<{ shares: ShareLink[] }>(`${paths.document(project, slug)}/shares`)).shares,
    enabled,
  });
}

export function useConnections() {
  return useQuery({
    queryKey: ["connections"],
    queryFn: async () => (await api.get<{ connections: Connection[] }>("/oauth/connections")).connections,
  });
}

export function useSystem() {
  return useQuery({ queryKey: ["system"], queryFn: () => api.get<SystemReport>("/admin/system") });
}

/** After any change to documents, refetch everything that lists or counts them. */
export function invalidateDocuments(qc: QueryClient) {
  for (const key of ["document", "versions", "search", "projects", "project", "tags", "tasks"]) {
    void qc.invalidateQueries({ queryKey: [key] });
  }
}
