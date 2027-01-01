// Typed client for the server's /api routes.

export type Role = "admin" | "member";
export type ProjectRole = "owner" | "editor" | "viewer";
export type Visibility = "private" | "workspace";
export const DOCUMENT_TYPES = [
  "pdf",
  "word",
  "spreadsheet",
  "presentation",
  "image",
  "audio",
  "video",
  "html",
  "react",
  "markdown",
  "svg",
  "mermaid",
  "code",
  "json",
  "csv",
  "text",
  "other",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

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
  /** The person's own Claude API key: only its last characters are ever sent. */
  claude: ClaudeSettings;
  /** Other model providers on offer (OpenAI, DeepSeek, Qwen…), with the person's key where they added one. */
  providers: ProviderSettings[];
  /** Which models can write summaries and fill in forms for this person. */
  engines: Engines;
}

export interface ClaudeModel {
  id: string;
  name: string;
  line: string | null;
}

export type ClaudeSettings =
  | { configured: false }
  | { configured: true; hint: string; model: string; menuModels: string[]; usable: boolean; updatedAt: string };

export interface Engines {
  local: { model: string; visionModel: string } | null;
  claude: { model: string } | null;
  /** Other providers the person added a key for; `id` is the engine to ask for. */
  others: { id: string; name: string; model: string }[];
}
/** "claude", "local" or the id of one of `Engines.others`. */
export type EngineChoice = string;

/** A hosted model provider, and the person's key for it: only its last characters are ever sent. */
export interface ProviderSettings {
  id: string;
  name: string;
  key: { hint: string; model: string; usable: boolean; updatedAt: string } | null;
}

export type SummaryState = (
  /** byHand: an editor wrote or corrected it, and `model` is their name. */
  | { state: "done"; summary: string; description: string; model: string; byHand: boolean; createdAt: string }
  | { state: "failed"; error: string; model: string }
  | { state: "short"; minChars: number }
  | { state: "waiting" | "unavailable" | "queued" | "missing" | "none" }
) & { running: string | null; lastError: string | null };

export interface Suggestion {
  title: string;
  description: string;
  tags: string[];
}

/** A background job of the person's, shown as a notification. */
export interface Activity {
  id: string;
  /** "brief" is a project's: its slug is "". */
  kind: "draft" | "summary" | "tasks" | "brief";
  title: string;
  ref: string;
  project: string;
  slug: string;
  /** stopped: the person stopped it; what it had saved by then stays. */
  state: "running" | "done" | "failed" | "stopped";
  message: string;
  startedAt: string;
  finishedAt: string | null;
}

export type SuggestionJob =
  | { state: "running"; step: string }
  | { state: "done"; suggestion: Suggestion; model: string }
  | { state: "failed"; error: string };

export interface AuthStatus {
  needsSetup: boolean;
  /** Set when single sign-on is configured: the provider's display name. */
  sso: { name: string } | null;
  /** Whether this server can send email, and so reset a forgotten password. */
  email: boolean;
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
  documentCount: number;
}

export interface Person {
  id: string;
  name: string;
}

export interface DocumentSummary {
  id: string;
  ref: string;
  project: string;
  slug: string;
  title: string;
  type: DocumentType;
  description: string;
  tags: string[];
  latestVersion: number;
  createdBy: Person;
  updatedAt: string;
  deleted: boolean;
  /** Saved straight away while a model fills in its details, or awaiting review. */
  draft: boolean;
  /** Present for text searches: the best-matching passage, split into matched and plain parts. */
  snippet?: { text: string; match: boolean }[];
  /** With semantic search on: whether this hit matched the words, the meaning, or both. */
  match?: "keyword" | "meaning" | "both";
}

type Passage = { text: string; match: boolean }[];
type FoundIn = { project: string; slug: string; title: string };
/** GET /search/other: what matched beside documents, each with the document it belongs to. */
export interface OtherResults {
  tasks: { id: string; status: TaskStatus; snippet: Passage; document: FoundIn }[];
  comments: { id: string; author: string; createdAt: string; snippet: Passage; document: FoundIn }[];
  summaries: { snippet: Passage; document: FoundIn }[];
}
/** A search kept to run again; `query` is the search page's query string. */
export interface SavedSearch {
  id: string;
  name: string;
  query: string;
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

export interface DocumentDetail extends Omit<DocumentSummary, "snippet"> {
  sourceUrl: string | null;
  previewable: boolean;
  latest: Version;
  createdAt: string;
}

export interface SavedDocument extends DocumentDetail {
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

export interface DocumentComment {
  id: string;
  version: number | null;
  body: string;
  author: { id: string; name: string };
  createdAt: string;
  editedAt: string | null;
  canEdit: boolean;
  canDelete: boolean;
}

export type TaskStatus = "todo" | "doing" | "done" | "deferred";

/** How many tasks stand where. */
export type TaskProgress = Record<TaskStatus, number> & { total: number };

export interface Task {
  id: string;
  document: { ref: string; slug: string; title: string };
  /** The document version it was taken from. */
  version: number;
  title: string;
  notes: string;
  assignee: string;
  dueDate: string | null;
  status: TaskStatus;
  /** Why it isn't being worked on; "" unless deferred, and when nobody said. */
  deferredReason: string;
  /** Its place in its column on the board, from the top; null: after the placed ones. */
  rank: number | null;
  /** Which model wrote it; null when a person did. */
  model: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** Its ticket on the connected board, once someone sent it there. */
  ticket: { key: string; url: string | null } | null;
}

/** A document an answer was written from; `n` is the number it is cited by. */
export interface AskSource {
  n: number;
  ref: string;
  project: string;
  slug: string;
  title: string;
  version: number;
}

/** One question and its answer. While it is `running`, `answer` is what has been written so far. */
export interface AskTurn {
  id: string;
  question: string;
  createdAt: string;
  state: "running" | "done" | "stopped" | "failed";
  step: string;
  answer: string;
  sources: AskSource[];
  model: string;
  error: string;
  /** The answer drew on a document the person can no longer read, so it isn't shown. */
  withheld: boolean;
}

/** Something the person was told: news of what they watch, or a comment naming them. */
export interface AppNotification {
  id: string;
  kind: "document" | "version" | "comment" | "mention";
  document: { project: string; slug: string; title: string };
  version: number;
  /** Who did it, by name. */
  by: string;
  /** The start of the comment, for a comment or a mention. */
  excerpt: string;
  createdAt: string;
  read: boolean;
}

/** A saved conversation, as listed. */
export interface AskConversation {
  id: string;
  title: string;
  updatedAt: string;
  turns: number;
  /** The document it is about, when it was started on one. */
  document: { slug: string; title: string } | null;
}

/** A project's brief: what it is, who is in it and what its documents are. */
export interface ProjectBrief {
  brief: {
    text: string;
    /** The model that wrote it; null once a person has edited it. */
    model: string | null;
    updatedBy: string;
    updatedAt: string;
    /** Documents added or changed since, which the brief doesn't know about. */
    changedSince: number;
  } | null;
  /** Who is writing it right now. */
  running: string | null;
}

/** The board column for each status; "deferred" is "" or missing when the board has none for it. */
export type BoardColumns = Record<TaskStatus, string>;

export interface BoardSettings {
  /** Whether this server has a task board set up at all. */
  available: boolean;
  link: { project: string; board: string; columns: BoardColumns; syncedAt: string | null; error: string | null } | null;
}

export interface BoardChoice {
  key: string;
  name: string;
  boards: { name: string; columns: string[]; suggested: BoardColumns }[];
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
  counts: { users: number; projects: number; documents: number; versions: number };
  storage: { databaseBytes: number; blobCount: number; blobBytes: number; unreferencedCount: number; unreferencedBytes: number };
  semanticSearch:
    | { enabled: false }
    | { enabled: true; model: string; server: string; indexed: number; pending: number; chunks: number; lastError: { message: string; at: string } | null };
  textExtraction: {
    pdf: boolean;
    scannedPdf: boolean;
    ocr: boolean;
    transcription: { server: string; model: string; ffmpeg: boolean } | null;
    done: number;
    failed: number;
    pending: number;
    waiting: number;
    lastError: { message: string; at: string } | null;
  };
  summaries: {
    local: { server: string; model: string; visionModel: string } | null;
    done: number;
    failed: number;
    waiting: number;
    running: number;
    lastError: { message: string; at: string } | null;
  };
}

export interface TagCount {
  name: string;
  count: number;
}

export interface SearchResult {
  items: DocumentSummary[];
  nextOffset: number | null;
}

export interface SaveBody {
  draft?: boolean;
  /** With draft: who fills in what was left empty, in the background. */
  autofill?: EngineChoice;
  /** With autofill "claude": a model other than the person's default. */
  autofillModel?: string;
  title?: string;
  slug?: string;
  type?: DocumentType;
  description?: string;
  sourceUrl?: string | null;
  tags?: string[];
  content?: string;
  encoding?: "utf8" | "base64";
  /** From uploadFile, instead of content. */
  upload?: string;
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
  document: (p: string, a: string) => `/projects/${seg(p)}/documents/${seg(a)}`,
  content: (p: string, a: string, v?: number) => `/api/projects/${seg(p)}/documents/${seg(a)}/content${qs({ v })}`,
};

/**
 * Streams a file to POST /api/uploads, reporting progress (fetch can't, for uploads).
 * Returns the upload id to save with.
 */
export function uploadFile(file: File, onProgress: (fraction: number) => void): Promise<{ upload: string; size: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/uploads");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let data: any = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      const e = data?.error;
      reject(new ApiError(xhr.status, e?.code ?? "error", e?.message ?? `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new ApiError(0, "network", "The upload was interrupted. Check your connection and try again."));
    xhr.send(file);
  });
}

export type TextState =
  | { state: "text" | "none" }
  | { state: "pending" | "unavailable"; kind: Extraction }
  | { state: "done"; kind: Extraction; method: string; text: string; extractedAt: string }
  | { state: "failed"; kind: Extraction; method: string; error: string };
export type Extraction = "pdf" | "office" | "ocr" | "transcript";
/** GET …/text: the text read from a version, and where its summary stands. */
export interface SummaryVersion {
  id: number;
  summary: string;
  description: string;
  model: string;
  byHand: boolean;
  /** What the person who asked wanted from it, such as "focus on costs"; "" when nothing. */
  note: string;
  createdAt: string;
}
export type TextResponse = TextState & {
  summary: SummaryState;
  /** Every summary written of this file, oldest first, and the id of the one in use. */
  summaryHistory: { current: number | null; versions: SummaryVersion[] };
};

/** Fetches raw document content as text. */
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
