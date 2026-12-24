import type { Config } from "../config.js";
import type { Db } from "../db/index.js";
import type { BlobStore } from "../storage/blobs.js";

export interface Ctx {
  db: Db;
  blobs: BlobStore;
  config: Config;
}

export type UserRole = "admin" | "member";

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: UserRole;
  disabled: number;
  created_at: string;
}

/** Who is making a request, and how they authenticated. */
export interface Actor {
  user: UserRow;
  via: "session" | "token" | "oauth";
  /** True for read-only API tokens: every write is refused. */
  readOnly: boolean;
  tokenId?: string;
}

export function publicUser(u: UserRow) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    disabled: u.disabled === 1,
    createdAt: u.created_at,
  };
}
