import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { LLM_PROVIDERS, type LlmProvider } from "./lib/llm-providers.js";

export interface Config {
  port: number;
  host: string;
  /** Public URL the app is reached at; used for cookie security and Origin checks. */
  baseUrl: string;
  /** Port of the preview server, which renders untrusted documents on a separate origin. */
  previewPort: number;
  /** Public URL of the preview server. Must be a different origin from baseUrl. */
  previewUrl: string;
  dataDir: string;
  /** Built web UI. When the directory does not exist, only the API is served. */
  webDir: string;
  /** Key for signing preview links. From SECRET_KEY, else generated once into DATA_DIR. */
  secretKey: string;
  sessionTtlDays: number;
  inviteTtlDays: number;
  /** Largest file accepted, through streamed uploads. Inline JSON content has a lower cap (INLINE_MAX_BYTES). */
  maxDocumentBytes: number;
  /** Behind a reverse proxy: take the client address from X-Forwarded-For. */
  trustProxy: boolean;
  /**
   * Semantic search: an OpenAI-compatible embeddings server (Ollama, llama.cpp,
   * LocalAI, TEI) and the model to use. null leaves search keyword-only.
   */
  embeddings: { url: string; model: string } | null;
  /**
   * Transcripts of audio and video, for search: an endpoint taking OpenAI-style multipart
   * transcription requests (whisper.cpp server, Speaches, LocalAI, OpenAI). null: no transcripts.
   */
  transcription: { url: string; model: string } | null;
  /**
   * Summaries of documents and descriptions of images and video, and filling in the upload
   * form: an OpenAI-compatible chat server (Ollama, llama.cpp, LM Studio, vLLM) with a text
   * model and a vision model, which may be the same one. null: no summaries.
   */
  llm: { url: string; model: string; visionModel: string } | null;
  /**
   * Single sign-on through an OpenID Connect provider (Authentik, Authelia, Keycloak,
   * Pocket ID, Google…), registered as a confidential client. null: passwords only.
   */
  oidc: { issuer: string; clientId: string; clientSecret: string; name: string } | null;
  /**
   * The task board that projects can mirror their tasks to: the address of its MCP endpoint.
   * Set by whoever runs the server, never by users, so the server only ever calls this one
   * address with their tokens. null: no board sync.
   */
  boardUrl: string | null;
  /**
   * The SMTP server mail is sent through, as a URL (smtps://user:password@host:465), and the
   * address it comes from. null: no email, and invites, password resets and reminders by mail are off.
   */
  mail: { url: string; from: string } | null;
  /** The hosted model providers people can add their own keys for. Not an env setting: tests swap it for a stand-in. */
  providers: LlmProvider[];
}

function str(name: string): string | undefined {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? undefined : raw;
}

function int(name: string, fallback: number): number {
  const raw = str(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function url(name: string, value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  try {
    new URL(trimmed);
  } catch {
    throw new Error(`${name} must be an absolute URL, got "${value}"`);
  }
  return trimmed;
}

function oidcConfig(): Config["oidc"] {
  const issuer = str("OIDC_ISSUER");
  if (!issuer) return null;
  const clientId = str("OIDC_CLIENT_ID");
  const clientSecret = str("OIDC_CLIENT_SECRET");
  if (!clientId || !clientSecret) throw new Error("OIDC_ISSUER needs OIDC_CLIENT_ID and OIDC_CLIENT_SECRET");
  // Issuers are compared exactly with the ID token's iss claim, so keep the value as given
  // apart from a trailing slash, which providers disagree on.
  return { issuer: url("OIDC_ISSUER", issuer), clientId, clientSecret, name: str("OIDC_NAME") ?? "SSO" };
}

function mailConfig(): Config["mail"] {
  const smtp = str("SMTP_URL");
  if (!smtp) return null;
  const from = str("MAIL_FROM");
  if (!from) throw new Error("SMTP_URL needs MAIL_FROM, the address mail is sent from");
  if (!/^smtps?:\/\//.test(smtp)) throw new Error("SMTP_URL must start with smtp:// or smtps://");
  return { url: smtp, from };
}

function llmConfig(): Config["llm"] {
  const base = str("LLM_URL");
  if (!base) return null;
  const model = str("LLM_MODEL") ?? "gemma3:4b";
  return { url: url("LLM_URL", base), model, visionModel: str("LLM_VISION_MODEL") ?? model };
}

/** Reads the signing key from DATA_DIR/secret.key, creating it on first start. */
function persistedSecret(dataDir: string): string {
  const file = path.join(dataDir, "secret.key");
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const secret = randomBytes(32).toString("base64url");
  try {
    fs.writeFileSync(file, secret + "\n", { flag: "wx", mode: 0o600 });
    return secret;
  } catch (err) {
    // Another process created it first: use theirs.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return fs.readFileSync(file, "utf8").trim();
    throw err;
  }
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const port = overrides.port ?? int("PORT", 8080);
  const previewPort = overrides.previewPort ?? int("PREVIEW_PORT", port + 1);
  const baseUrl = url("BASE_URL", overrides.baseUrl ?? str("BASE_URL") ?? `http://localhost:${port}`);
  const previewUrl = url(
    "PREVIEW_URL",
    overrides.previewUrl ?? str("PREVIEW_URL") ?? `http://localhost:${previewPort}`,
  );
  if (new URL(baseUrl).origin === new URL(previewUrl).origin) {
    throw new Error("PREVIEW_URL must be a different origin from BASE_URL, or previews could act as the signed-in user");
  }
  const dataDir = path.resolve(overrides.dataDir ?? str("DATA_DIR") ?? "./data");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const secretKey = overrides.secretKey ?? str("SECRET_KEY") ?? persistedSecret(dataDir);
  if (secretKey.length < 32) throw new Error("SECRET_KEY must be at least 32 characters");
  return {
    port,
    host: str("HOST") ?? "0.0.0.0",
    sessionTtlDays: int("SESSION_TTL_DAYS", 30),
    inviteTtlDays: int("INVITE_TTL_DAYS", 7),
    maxDocumentBytes: int("MAX_DOCUMENT_BYTES", 1024 * 1024 * 1024),
    trustProxy: ["1", "true"].includes((str("TRUST_PROXY") ?? "").toLowerCase()),
    embeddings: str("EMBEDDINGS_URL")
      ? { url: url("EMBEDDINGS_URL", str("EMBEDDINGS_URL")!), model: str("EMBEDDINGS_MODEL") ?? "nomic-embed-text" }
      : null,
    transcription: str("TRANSCRIBE_URL")
      ? { url: url("TRANSCRIBE_URL", str("TRANSCRIBE_URL")!), model: str("TRANSCRIBE_MODEL") ?? "whisper-1" }
      : null,
    llm: llmConfig(),
    oidc: oidcConfig(),
    mail: mailConfig(),
    boardUrl: str("BOARD_URL") ? url("BOARD_URL", str("BOARD_URL")!) : null,
    providers: LLM_PROVIDERS,
    webDir: path.resolve(str("WEB_DIR") ?? path.join(here, "web")),
    ...overrides,
    previewPort,
    baseUrl,
    previewUrl,
    dataDir,
    secretKey,
  };
}
