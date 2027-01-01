import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { publicUser, type Ctx } from "../../services/context.js";
import { AppError } from "../../lib/errors.js";
import * as claude from "../../services/claude-keys.js";
import * as providers from "../../services/providers.js";
import * as oidc from "../../services/oidc.js";
import { mailEnabled } from "../../services/mail.js";
import * as users from "../../services/users.js";
import { actorOf, SESSION_COOKIE, type C, type Env } from "../env.js";
import { clientIp, RateLimiter } from "../middleware.js";
import { body } from "../validate.js";

const email = z.email().max(254);
const password = z.string().min(1).max(256);

export function authRoutes(ctx: Ctx) {
  const app = new Hono<Env>();
  const secure = ctx.config.baseUrl.startsWith("https://");
  // 10 attempts per 15 minutes per (email, client) pair.
  const limiter = new RateLimiter(10, 15 * 60 * 1000);

  const startSession = (c: C, session: { value: string; expiresAt: Date }) =>
    setCookie(c, SESSION_COOKIE, session.value, {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      expires: session.expiresAt,
    });

  /** Whether the workspace still needs its first (admin) account. */
  app.get("/status", (c) =>
    c.json({ needsSetup: users.userCount(ctx) === 0, sso: ctx.config.oidc ? { name: ctx.config.oidc.name } : null, email: mailEnabled(ctx) }),
  );

  app.post("/register", async (c) => {
    const input = await body(
      c,
      z.object({
        email,
        name: z.string().trim().min(1).max(100),
        password,
        inviteToken: z.string().optional(),
      }),
    );
    limiter.hit(`register:${clientIp(c, ctx.config.trustProxy)}`);
    const user = await users.register(ctx, input);
    startSession(c, users.createSession(ctx, user.id));
    return c.json({ user }, 201);
  });

  app.post("/login", async (c) => {
    const input = await body(c, z.object({ email, password }));
    const key = `login:${input.email.toLowerCase()}:${clientIp(c, ctx.config.trustProxy)}`;
    limiter.hit(key);
    const { token, user } = await users.login(ctx, input.email, input.password);
    limiter.reset(key);
    startSession(c, token);
    return c.json({ user });
  });

  /** Mails a link to set a new password. The answer is the same whether or not the address has an account. */
  app.post("/forgot", async (c) => {
    const input = await body(c, z.object({ email }));
    limiter.hit(`forgot:${clientIp(c, ctx.config.trustProxy)}`);
    limiter.hit(`forgot:${input.email.toLowerCase()}`);
    users.requestPasswordReset(ctx, input.email);
    return c.body(null, 204);
  });

  app.post("/reset", async (c) => {
    const input = await body(c, z.object({ token: z.string().min(1).max(200), password }));
    limiter.hit(`reset:${clientIp(c, ctx.config.trustProxy)}`);
    await users.resetPassword(ctx, input.token, input.password);
    return c.body(null, 204);
  });

  app.post("/logout", (c) => {
    const token = c.get("sessionToken");
    if (token) users.destroySession(ctx, token);
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure });
    return c.body(null, 204);
  });

  app.get("/me", (c) => {
    const actor = actorOf(c);
    return c.json({
      user: publicUser(actor.user),
      via: actor.via,
      readOnly: actor.readOnly,
      hasPassword: actor.user.password_hash !== "",
      sso: oidc.identityOf(ctx, actor),
      claude: claude.claudeSettings(ctx, actor),
      providers: providers.providerSettings(ctx, actor),
      engines: claude.engineChoices(ctx, actor),
    });
  });

  /** The person's own Claude API key, for the summaries and autofill they ask for. Never sent back. */
  app.put("/me/claude", async (c) => {
    const input = await body(
      c,
      z.object({ apiKey: z.string().max(300).optional(), model: z.string().trim().min(1).max(100).optional(),
        menuModels: z.array(z.string().max(100)).max(50).optional(),
      }),
    );
    return c.json({ claude: await claude.setClaudeKey(ctx, actorOf(c), input) });
  });

  app.get("/me/claude/models", async (c) => c.json({ models: await claude.claudeModels(ctx, actorOf(c)) }));

  app.delete("/me/claude", (c) => {
    claude.removeClaudeKey(ctx, actorOf(c));
    return c.body(null, 204);
  });

  /** The person's own keys for other model providers (OpenAI, DeepSeek, Qwen…). Never sent back. */
  app.post("/me/providers/:id/models", async (c) => {
    const { apiKey } = await body(c, z.object({ apiKey: z.string().max(300).optional() }));
    return c.json({ models: await providers.providerModels(ctx, actorOf(c), c.req.param("id"), apiKey) });
  });

  app.put("/me/providers/:id", async (c) => {
    const input = await body(c, z.object({ apiKey: z.string().max(300).optional(), model: z.string().trim().min(1).max(100) }));
    return c.json({ providers: await providers.setProviderKey(ctx, actorOf(c), c.req.param("id"), input) });
  });

  app.delete("/me/providers/:id", (c) => {
    providers.removeProviderKey(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  app.patch("/me", async (c) => {
    const actor = actorOf(c);
    const input = await body(c, z.object({ name: z.string().trim().min(1).max(100) }));
    return c.json({ user: users.updateUser(ctx, actor, actor.user.id, input) });
  });

  app.post("/password", async (c) => {
    const actor = actorOf(c);
    // currentPassword is empty for accounts created through SSO, which have none yet.
    const input = await body(c, z.object({ currentPassword: z.string().max(256).default(""), newPassword: password }));
    limiter.hit(`password:${actor.user.id}`);
    await users.changePassword(
      ctx,
      actor,
      input.currentPassword,
      input.newPassword,
      c.get("sessionToken") ?? undefined,
    );
    return c.body(null, 204);
  });

  // ------------------------------------------------------------ single sign-on
  // The provider redirects the browser here, so these are plain GETs that answer with redirects.
  // Errors go back to the page that started, as ?sso_error=, for the UI to show.
  const flowCookie = { httpOnly: true, secure, sameSite: "Lax" as const, path: "/api/auth/oidc" };
  const failTo = (page: string, err: unknown) => {
    if (!(err instanceof AppError)) throw err;
    return `${page}?sso_error=${encodeURIComponent(err.message)}`;
  };

  app.get("/oidc/start", async (c) => {
    const mode = c.req.query("mode") === "link" ? "link" : "login";
    try {
      const flow = await oidc.beginSignIn(ctx, {
        mode,
        returnTo: c.req.query("returnTo"),
        invite: c.req.query("invite"),
        actor: c.get("actor"),
      });
      setCookie(c, oidc.OIDC_COOKIE, flow.cookie, { ...flowCookie, maxAge: flow.maxAgeSeconds });
      return c.redirect(flow.url);
    } catch (err) {
      return c.redirect(failTo(mode === "link" ? "/settings" : "/login", err));
    }
  });

  app.get("/oidc/callback", async (c) => {
    const cookie = getCookie(c, oidc.OIDC_COOKIE);
    deleteCookie(c, oidc.OIDC_COOKIE, flowCookie);
    const mode = oidc.flowMode(ctx, cookie);
    try {
      const done = await oidc.completeSignIn(ctx, cookie, c.req.query(), c.get("actor"));
      if (done.mode === "link") return c.redirect("/settings?sso=connected");
      startSession(c, users.createSession(ctx, done.user.id));
      return c.redirect(done.returnTo);
    } catch (err) {
      return c.redirect(failTo(mode === "link" ? "/settings" : "/login", err));
    }
  });

  app.delete("/oidc/identity", (c) => {
    oidc.disconnectIdentity(ctx, actorOf(c));
    return c.body(null, 204);
  });

  // ----------------------------------------------------------- personal tokens
  app.get("/tokens", (c) => c.json({ tokens: users.listTokens(ctx, actorOf(c)) }));

  app.post("/tokens", async (c) => {
    const input = await body(
      c,
      z.object({ name: z.string().trim().min(1).max(100), readOnly: z.boolean().default(false) }),
    );
    return c.json(users.createToken(ctx, actorOf(c), input.name, input.readOnly), 201);
  });

  app.delete("/tokens/:id", (c) => {
    users.revokeToken(ctx, actorOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  return app;
}
