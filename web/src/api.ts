// Typed client for the server's /api routes.

export type Role = "admin" | "member";
export type ProjectRole = "owner" | "editor" | "viewer";
export type Visibility = "private" | "workspace";
export type ArtifactType =
  | "html"
  | "react"
  | "markdown"
  | "svg"
  | "mermaid"
  | "code"
  | "json"
  | "csv"
  | "text"
  | "image"
  | "other";

export const ARTIFACT_TYPES: ArtifactType[] = [
  "html",
  "react",
  "markdown",
  "svg",
  "mermaid",
  "code",
  "json",
  "csv",
  "text",
  "image",
  "other",
];

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  disabled: boolean;
  createdAt: string;
}

export interface Me {
  user: User;
  via: "session" | "token";
  readOnly: boolean;
  /** False for accounts created through single sign-on that never set a password. */
  hasPassword: boolean;
  /** The connected single sign-on account, when SSO is configured and connected. */
  sso: { email: string | null; connectedAt: string; lastLoginAt: string | null } | null;
}

export interface AuthStatus {
  needsSetup: boolean;
  /** Set when single sign-on is configured: the provider's display name. */
  sso: { name: string } | null;
}

/** Starts single sign-on: a full-page navigation, since the provider's login page takes over. */
export function ssoStartUrl(params: { returnTo?: string; invite?: string; mode?: "link" }): string {
  const q = new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => Boolean(e[1])));
  return `/api/auth/oidc/start?${q}`;
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  description: string;
  visibility: Visibility;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  archivedAt: string | null;
  access: ProjectRole;
  artifactCount: number;
}

export interface Person {
  id: string;
  name: string;
}

export interface ArtifactSummary {
  id: string;
  ref: string;
  project: string;
  slug: string;
  title: string;
  type: ArtifactType;
  description: string;
  tags: string[];
  latestVersion: number;
  createdBy: Person;
  updatedAt: string;
  deleted: boolean;
  /** Present for text searches: the best-matching passage, split into matched and plain parts. */
  snippet?: { text: string; match: boolean }[];
  /** With semantic search on: whether this hit matched the words, the meaning, or both. */
  match?: "keyword" | "meaning" | "both";
}

export interface Version {
  version: number;
  ref: string;
  size: number;
  mimeType: string;
  filename: string | null;
  sha256: string;
  message: string;
  createdBy: Person;
  createdAt: string;
}

export interface ArtifactDetail extends Omit<ArtifactSummary, "snippet"> {
  sourceUrl: string | null;
  previewable: boolean;
  latest: Version;
  createdAt: string;
}

export interface SavedArtifact extends ArtifactDetail {
  created: boolean;
  unchanged: boolean;
}

export interface Member {
  userId: string;
  email: string;
  name: string;
  role: ProjectRole;
  addedAt: string;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  readOnly: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface Invite {
  id: string;
  email: string | null;
  role: Role;
  createdBy: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface AuditEntry {
  id: number;
  userId: string | null;
  userEmail: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ShareLink {
  id: string;
  url: string;
  /** null: follows the latest version. */
  version: number | null;
  createdBy: { id: string; name: string };
  createdAt: string;
  expiresAt: string | null;
  expired: boolean;
  viewCount: number;
  lastViewedAt: string | null;
}

export interface ArtifactComment {
  id: string;
  version: number | null;
  body: string;
  author: { id: string; name: string };
  createdAt: string;
  editedAt: string | null;
  canEdit: boolean;
  canDelete: boolean;
}

export interface Connection {
  id: string;
  name: string;
  redirectHost: string;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SystemReport {
  app: { version: string; node: string; sqlite: string; schemaVersion: number; uptimeSeconds: number; dataDir: string };
  counts: { users: number; projects: number; artifacts: number; versions: number };
  storage: { databaseBytes: number; blobCount: number; blobBytes: number; unreferencedCount: number; unreferencedBytes: number };
  semanticSearch:
    | { enabled: false }
    | { enabled: true; model: string; server: string; indexed: number; pending: number; chunks: number; lastError: { message: string; at: string } | null };
}

export interface TagCount {
  name: string;
  count: number;
}

export interface SearchResult {
  items: ArtifactSummary[];
  nextOffset: number | null;
}

export interface SaveBody {
  title?: string;
  slug?: string;
  type?: ArtifactType;
  description?: string;
  sourceUrl?: string | null;
  tags?: string[];
  content: string;
  encoding?: "utf8" | "base64";
  mimeType?: string;
  filename?: string;
  message?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "network", "Could not reach the server. Check your connection and try again.");
  }
  if (res.status === 204) return undefined as T;
  const isJson = res.headers.get("content-type")?.includes("application/json");
  const data: any = isJson ? await res.json() : await res.text();
  if (!res.ok) {
    const e = isJson ? data?.error : undefined;
    throw new ApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`, e?.details);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body: unknown = {}) => request<T>("POST", path, body),
  put: <T>(path: string, body: unknown = {}) => request<T>("PUT", path, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
  delete: <T = void>(path: string) => request<T>("DELETE", path),
};

/** Builds "?a=1&tag=x&tag=y", skipping empty values. */
export function qs(params: Record<string, string | number | boolean | string[] | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "" || value === false) continue;
    if (Array.isArray(value)) value.forEach((v) => sp.append(key, v));
    else sp.set(key, String(value));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

const seg = encodeURIComponent;

export const paths = {
  project: (p: string) => `/projects/${seg(p)}`,
  artifact: (p: string, a: string) => `/projects/${seg(p)}/artifacts/${seg(a)}`,
  content: (p: string, a: string, v?: number) => `/api/projects/${seg(p)}/artifacts/${seg(a)}/content${qs({ v })}`,
};

/** Fetches raw artifact content as text. */
export async function fetchContent(p: string, a: string, v?: number): Promise<string> {
  const res = await fetch(paths.content(p, a, v), { credentials: "same-origin" });
  if (!res.ok) {
    const data: any = await res.json().catch(() => null);
    throw new ApiError(res.status, data?.error?.code ?? "error", data?.error?.message ?? `Request failed (${res.status})`);
  }
  return res.text();
}

export function isTextual(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType.endsWith("+xml") ||
    mimeType.endsWith("+json")
  );
}
