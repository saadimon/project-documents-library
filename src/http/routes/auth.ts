import { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { publicUser, type Ctx } from "../../services/context.js";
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
  app.get("/status", (c) => c.json({ needsSetup: users.userCount(ctx) === 0 }));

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

  app.post("/logout", (c) => {
    const token = c.get("sessionToken");
    if (token) users.destroySession(ctx, token);
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure });
    return c.body(null, 204);
  });

  app.get("/me", (c) => {
    const actor = actorOf(c);
    return c.json({ user: publicUser(actor.user), via: actor.via, readOnly: actor.readOnly });
  });

  app.patch("/me", async (c) => {
    const actor = actorOf(c);
    const input = await body(c, z.object({ name: z.string().trim().min(1).max(100) }));
    return c.json({ user: users.updateUser(ctx, actor, actor.user.id, input) });
  });

  app.post("/password", async (c) => {
    const actor = actorOf(c);
    const input = await body(c, z.object({ currentPassword: password, newPassword: password }));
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
