import { now, transaction } from "../db/index.js";
import { all, one, run } from "../db/query.js";
import {
  getDummyHash,
  hashPassword,
  hashSecret,
  newId,
  newSecret,
  verifyPassword,
} from "../lib/crypto.js";
import { AppError, badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors.js";
import { audit } from "./audit.js";
import { mailEnabled, sendMail, signature } from "./mail.js";
import { publicUser, type Actor, type Ctx, type UserRole, type UserRow } from "./context.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export const MIN_PASSWORD_LENGTH = 8;

export function assertPasswordPolicy(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw badRequest(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > 256) throw badRequest("Password must be at most 256 characters");
}

export function requireAdmin(actor: Actor): void {
  if (actor.user.role !== "admin") throw forbidden("Only workspace admins can do that");
}

export function requireWritable(actor: Actor): void {
  if (actor.readOnly) throw forbidden("This API token is read-only");
}

/** The id and display name shown as a document's or version's author. */
export function userSummary(ctx: Ctx, id: string): { id: string; name: string } {
  const u = one<{ name: string }>(ctx.db, "SELECT name FROM users WHERE id = ?", id);
  return { id, name: u?.name ?? "Unknown user" };
}

export function userCount(ctx: Ctx): number {
  return one<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM users")!.n;
}

// ---------------------------------------------------------------- registration

interface InviteRow {
  id: string;
  token_hash: string;
  email: string | null;
  role: UserRole;
  created_by: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

export async function register(
  ctx: Ctx,
  input: { email: string; name: string; password: string; inviteToken?: string | undefined },
) {
  assertPasswordPolicy(input.password);
  const passwordHash = await hashPassword(input.password);
  return publicUser(createAccount(ctx, { ...input, passwordHash }, "password"));
}

/**
 * The first user to register becomes the workspace admin and needs no invite.
 * Everyone after that needs a valid invite token. An empty passwordHash makes an
 * account that only signs in through SSO.
 */
export function createAccount(
  ctx: Ctx,
  input: { email: string; name: string; passwordHash: string; inviteToken?: string | undefined },
  via: "password" | "oidc",
): UserRow {
  const email = input.email.trim();
  return transaction(ctx.db, () => {
    const first = userCount(ctx) === 0;
    let role: UserRole = "admin";
    let invite: InviteRow | undefined;
    if (!first) {
      if (!input.inviteToken) throw forbidden("Registration requires an invite");
      invite = one<InviteRow>(
        ctx.db,
        "SELECT * FROM invites WHERE token_hash = ?",
        hashSecret(input.inviteToken),
      );
      if (!invite || invite.used_at || invite.expires_at < now()) {
        throw forbidden("This invite is invalid, expired or already used");
      }
      if (invite.email && invite.email.toLowerCase() !== email.toLowerCase()) {
        throw forbidden("This invite was issued for a different email address");
      }
      role = invite.role;
    }
    if (one(ctx.db, "SELECT 1 FROM users WHERE email = ?", email)) {
      throw conflict("An account with this email already exists");
    }
    const row: UserRow = {
      id: newId(),
      email,
      name: input.name.trim(),
      password_hash: input.passwordHash,
      role,
      disabled: 0,
      created_at: now(),
    };
    run(
      ctx.db,
      `INSERT INTO users (id, email, name, password_hash, role, disabled, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
      row.id,
      row.email,
      row.name,
      row.password_hash,
      row.role,
      row.created_at,
    );
    if (invite) {
      run(ctx.db, "UPDATE invites SET used_at = ?, used_by = ? WHERE id = ?", now(), row.id, invite.id);
    }
    audit(ctx, { user: row }, "user.register", "user", row.id, {
      role,
      via,
      viaInvite: invite?.id ?? null,
    });
    return row;
  });
}

// --------------------------------------------------------------------- sessions

export async function login(ctx: Ctx, email: string, password: string) {
  const user = one<UserRow>(ctx.db, "SELECT * FROM users WHERE email = ?", email.trim());
  // Always run a hash comparison, so response time does not reveal whether the email exists
  // or belongs to an SSO-only account (empty hash).
  const ok = await verifyPassword(password, user?.password_hash || (await getDummyHash()));
  if (!user || !ok) throw unauthorized("Invalid email or password");
  if (user.disabled) throw forbidden("This account is disabled");
  const token = createSession(ctx, user.id);
  audit(ctx, { user }, "user.login", "user", user.id);
  return { token, user: publicUser(user) };
}

export function createSession(ctx: Ctx, userId: string): { value: string; expiresAt: Date } {
  const value = newSecret("cas");
  const expiresAt = new Date(Date.now() + ctx.config.sessionTtlDays * DAY_MS);
  run(
    ctx.db,
    "INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    hashSecret(value),
    userId,
    expiresAt.toISOString(),
    now(),
  );
  return { value, expiresAt };
}

export function authenticateSession(ctx: Ctx, value: string): Actor | null {
  const row = one<UserRow & { expires_at: string }>(
    ctx.db,
    `SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ?`,
    hashSecret(value),
  );
  if (!row) return null;
  if (row.expires_at < now() || row.disabled) {
    run(ctx.db, "DELETE FROM sessions WHERE id_hash = ?", hashSecret(value));
    return null;
  }
  const { expires_at: _, ...user } = row;
  return { user, via: "session", readOnly: false };
}

export function destroySession(ctx: Ctx, value: string): void {
  run(ctx.db, "DELETE FROM sessions WHERE id_hash = ?", hashSecret(value));
}

export function purgeExpiredSessions(ctx: Ctx): number {
  return run(ctx.db, "DELETE FROM sessions WHERE expires_at < ?", now()).changes;
}

export async function changePassword(
  ctx: Ctx,
  actor: Actor,
  current: string,
  next: string,
  keepSession?: string,
) {
  requireWritable(actor);
  if (actor.via !== "session") throw forbidden("Passwords can only be changed from a signed-in session");
  // Accounts created through SSO have no password yet; they set one without a current password.
  if (actor.user.password_hash !== "" && !(await verifyPassword(current, actor.user.password_hash))) {
    throw new AppError(400, "invalid_password", "Current password is incorrect");
  }
  assertPasswordPolicy(next);
  const hash = await hashPassword(next);
  transaction(ctx.db, () => {
    run(ctx.db, "UPDATE users SET password_hash = ? WHERE id = ?", hash, actor.user.id);
    // Sign out every other session.
    run(
      ctx.db,
      "DELETE FROM sessions WHERE user_id = ? AND id_hash != ?",
      actor.user.id,
      keepSession ? hashSecret(keepSession) : "",
    );
    audit(ctx, actor, "user.password_change", "user", actor.user.id);
  });
}

const RESET_TTL_MS = 60 * 60 * 1000;

/**
 * Mails a link to set a new password, good for an hour, to the account with this address.
 * Says nothing about whether there is one: the answer is the same either way, and the mail
 * is sent after it, so neither the reply nor its timing tells an address apart.
 */
export function requestPasswordReset(ctx: Ctx, email: string): void {
  if (!mailEnabled(ctx)) throw new AppError(400, "no_email", "Email isn't set up on this server. Ask an admin to reset your password.");
  run(ctx.db, "DELETE FROM password_resets WHERE expires_at < ?", now());
  const user = one<UserRow>(ctx.db, "SELECT * FROM users WHERE email = ? AND disabled = 0", email.trim());
  if (!user) return;
  const value = newSecret("car");
  // One link at a time: asking again makes the earlier one useless.
  run(ctx.db, "DELETE FROM password_resets WHERE user_id = ?", user.id);
  run(
    ctx.db,
    "INSERT INTO password_resets (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    hashSecret(value),
    user.id,
    new Date(Date.now() + RESET_TTL_MS).toISOString(),
    now(),
  );
  audit(ctx, { user }, "user.password_reset_request", "user", user.id);
  void sendMail(ctx, {
    to: user.email,
    subject: "Set a new password",
    text: `Hello ${user.name},\n\nSomeone asked to reset the password for this address. To choose a new one, open this link within an hour:\n\n${ctx.config.baseUrl}/reset?token=${encodeURIComponent(value)}\n\nIf that wasn't you, ignore this message: your password stays as it is.${signature(ctx)}`,
  }).catch((err: Error) => console.warn(`Couldn't send a password reset: ${err.message}`));
}

/** Sets a new password with a mailed link, once, and signs the account out everywhere. */
export async function resetPassword(ctx: Ctx, token: string, password: string): Promise<void> {
  const find = () =>
    one<{ user_id: string }>(
      ctx.db,
      "SELECT r.user_id FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.token_hash = ? AND r.expires_at > ? AND u.disabled = 0",
      hashSecret(token),
      now(),
    );
  const invalid = () => new AppError(400, "invalid_reset", "This link is invalid, expired or already used. Ask for a new one.");
  if (!find()) throw invalid();
  assertPasswordPolicy(password);
  const hash = await hashPassword(password);
  transaction(ctx.db, () => {
    // Looked up again: two requests with one link must not both get through.
    const reset = find();
    if (!reset) throw invalid();
    const user = one<UserRow>(ctx.db, "SELECT * FROM users WHERE id = ?", reset.user_id)!;
    run(ctx.db, "UPDATE users SET password_hash = ? WHERE id = ?", hash, user.id);
    run(ctx.db, "DELETE FROM password_resets WHERE user_id = ?", user.id);
    run(ctx.db, "DELETE FROM sessions WHERE user_id = ?", user.id);
    audit(ctx, { user }, "user.password_reset", "user", user.id);
  });
}

// ------------------------------------------------------------------- API tokens

interface TokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  prefix: string;
  read_only: number;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

function publicToken(t: TokenRow) {
  return {
    id: t.id,
    name: t.name,
    prefix: t.prefix,
    readOnly: t.read_only === 1,
    lastUsedAt: t.last_used_at,
    createdAt: t.created_at,
  };
}

export function createToken(ctx: Ctx, actor: Actor, name: string, readOnly: boolean) {
  requireWritable(actor);
  // A token can never grant more than the token that created it.
  if (actor.via !== "session") throw forbidden("Only a signed-in session can create API tokens");
  const value = newSecret("pdl");
  const row: TokenRow = {
    id: newId(),
    user_id: actor.user.id,
    name: name.trim(),
    token_hash: hashSecret(value),
    prefix: value.slice(0, 10),
    read_only: readOnly ? 1 : 0,
    last_used_at: null,
    created_at: now(),
    revoked_at: null,
  };
  run(
    ctx.db,
    `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, read_only, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.user_id,
    row.name,
    row.token_hash,
    row.prefix,
    row.read_only,
    row.created_at,
  );
  audit(ctx, actor, "token.create", "api_token", row.id, { name: row.name, readOnly });
  return { ...publicToken(row), token: value };
}

export function listTokens(ctx: Ctx, actor: Actor) {
  return all<TokenRow>(
    ctx.db,
    "SELECT * FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC",
    actor.user.id,
  ).map(publicToken);
}

export function revokeToken(ctx: Ctx, actor: Actor, tokenId: string): void {
  requireWritable(actor);
  const { changes } = run(
    ctx.db,
    "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    now(),
    tokenId,
    actor.user.id,
  );
  if (!changes) throw notFound("Token");
  audit(ctx, actor, "token.revoke", "api_token", tokenId);
}

export function authenticateToken(ctx: Ctx, value: string): Actor | null {
  const row = one<UserRow & { token_id: string; read_only: number; last_used_at: string | null }>(
    ctx.db,
    `SELECT u.*, t.id AS token_id, t.read_only, t.last_used_at
     FROM api_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
    hashSecret(value),
  );
  if (!row || row.disabled) return null;
  const { token_id, read_only, last_used_at, ...user } = row;
  // Record usage at most once a minute to avoid a write per request.
  if (!last_used_at || Date.now() - Date.parse(last_used_at) > 60_000) {
    run(ctx.db, "UPDATE api_tokens SET last_used_at = ? WHERE id = ?", now(), token_id);
  }
  return { user, via: "token", readOnly: read_only === 1, tokenId: token_id };
}

// ---------------------------------------------------------------------- invites

function publicInvite(i: InviteRow) {
  return {
    id: i.id,
    email: i.email,
    role: i.role,
    createdBy: i.created_by,
    expiresAt: i.expires_at,
    usedAt: i.used_at,
    createdAt: i.created_at,
  };
}

/**
 * Creates an invite link. When it is for an address and email is set up, the link is mailed
 * there too; `emailed` says whether that worked, and the link is returned either way.
 */
export async function createInvite(ctx: Ctx, actor: Actor, input: { email?: string | undefined; role: UserRole }) {
  requireAdmin(actor);
  requireWritable(actor);
  const value = newSecret("cai");
  const row: InviteRow = {
    id: newId(),
    token_hash: hashSecret(value),
    email: input.email?.trim() || null,
    role: input.role,
    created_by: actor.user.id,
    expires_at: new Date(Date.now() + ctx.config.inviteTtlDays * DAY_MS).toISOString(),
    used_at: null,
    created_at: now(),
  };
  run(
    ctx.db,
    `INSERT INTO invites (id, token_hash, email, role, created_by, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.token_hash,
    row.email,
    row.role,
    row.created_by,
    row.expires_at,
    row.created_at,
  );
  audit(ctx, actor, "invite.create", "invite", row.id, { email: row.email, role: row.role });
  const url = `${ctx.config.baseUrl}/register?invite=${encodeURIComponent(value)}`;
  let emailed = false;
  let emailError: string | null = null;
  if (row.email && mailEnabled(ctx)) {
    try {
      await sendMail(ctx, {
        to: row.email,
        subject: `${actor.user.name} invited you to the Project Documents Library`,
        text: `${actor.user.name} invited you to their document library. To make your account, open this link:\n\n${url}\n\nIt works once, until ${row.expires_at.slice(0, 10)}.${signature(ctx)}`,
      });
      emailed = true;
    } catch (err) {
      emailError = (err as Error).message;
    }
  }
  return { ...publicInvite(row), token: value, url, emailed, emailError };
}

export function listInvites(ctx: Ctx, actor: Actor) {
  requireAdmin(actor);
  return all<InviteRow>(
    ctx.db,
    "SELECT * FROM invites WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
    now(),
  ).map(publicInvite);
}

export function revokeInvite(ctx: Ctx, actor: Actor, inviteId: string): void {
  requireAdmin(actor);
  requireWritable(actor);
  const { changes } = run(ctx.db, "DELETE FROM invites WHERE id = ? AND used_at IS NULL", inviteId);
  if (!changes) throw notFound("Invite");
  audit(ctx, actor, "invite.revoke", "invite", inviteId);
}

// ------------------------------------------------------------- user management

export function listUsers(ctx: Ctx, actor: Actor) {
  requireAdmin(actor);
  return all<UserRow>(ctx.db, "SELECT * FROM users ORDER BY created_at").map(publicUser);
}

/** Directory of active users, so members can add colleagues to their projects. */
export function userDirectory(ctx: Ctx) {
  return all<UserRow>(ctx.db, "SELECT * FROM users WHERE disabled = 0 ORDER BY name").map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
  }));
}

export function updateUser(
  ctx: Ctx,
  actor: Actor,
  userId: string,
  patch: { name?: string | undefined; role?: UserRole | undefined; disabled?: boolean | undefined },
) {
  const self = actor.user.id === userId;
  if (!self || patch.role !== undefined || patch.disabled !== undefined) requireAdmin(actor);
  requireWritable(actor);
  return transaction(ctx.db, () => {
    const user = one<UserRow>(ctx.db, "SELECT * FROM users WHERE id = ?", userId);
    if (!user) throw notFound("User");
    const demoting = patch.role === "member" && user.role === "admin";
    const disabling = patch.disabled === true && !user.disabled && user.role === "admin";
    if (demoting || disabling) {
      const admins = one<{ n: number }>(
        ctx.db,
        "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0",
      )!.n;
      if (admins <= 1) throw conflict("The workspace must keep at least one active admin");
    }
    const next = {
      name: patch.name?.trim() ?? user.name,
      role: patch.role ?? user.role,
      disabled: patch.disabled === undefined ? user.disabled : patch.disabled ? 1 : 0,
    };
    run(
      ctx.db,
      "UPDATE users SET name = ?, role = ?, disabled = ? WHERE id = ?",
      next.name,
      next.role,
      next.disabled,
      userId,
    );
    if (next.disabled) {
      run(ctx.db, "DELETE FROM sessions WHERE user_id = ?", userId);
    }
    audit(ctx, actor, "user.update", "user", userId, patch);
    return publicUser({ ...user, ...next });
  });
}
