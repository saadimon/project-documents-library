import path from "node:path";

export interface Config {
  port: number;
  host: string;
  /** Public URL the app is reached at; used for cookie security and Origin checks. */
  baseUrl: string;
  dataDir: string;
  sessionTtlDays: number;
  inviteTtlDays: number;
  maxArtifactBytes: number;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function str(name: string): string | undefined {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? undefined : raw;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const port = overrides.port ?? int("PORT", 8080);
  const baseUrl = (overrides.baseUrl ?? str("BASE_URL") ?? `http://localhost:${port}`).replace(/\/+$/, "");
  try {
    new URL(baseUrl);
  } catch {
    throw new Error(`BASE_URL must be an absolute URL, got "${baseUrl}"`);
  }
  return {
    port,
    host: str("HOST") ?? "0.0.0.0",
    dataDir: path.resolve(str("DATA_DIR") ?? "./data"),
    sessionTtlDays: int("SESSION_TTL_DAYS", 30),
    inviteTtlDays: int("INVITE_TTL_DAYS", 7),
    maxArtifactBytes: int("MAX_ARTIFACT_BYTES", 10 * 1024 * 1024),
    ...overrides,
    baseUrl,
  };
}
