import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { outbox } from "../src/services/mail.js";
import { sendReminders } from "../src/services/reminders.js";
import { addUser, Client, makeApp, PASSWORD, setupAdmin } from "./helpers.js";

let env: ReturnType<typeof makeApp>;
beforeEach(() => {
  env = makeApp();
});
afterEach(() => env.cleanup());

describe("registration and invites", () => {
  it("makes the first user admin and then requires an invite", async () => {
    const anon = new Client(env.app);
    expect((await anon.get("/api/auth/status")).body).toMatchObject({ needsSetup: true });

    const { client: admin, user } = await setupAdmin(env.app);
    expect(user.role).toBe("admin");
    expect((await anon.get("/api/auth/status")).body).toMatchObject({ needsSetup: false });
    expect((await admin.get("/api/auth/me")).body.user.email).toBe("admin@example.com");

    const noInvite = await new Client(env.app).post("/api/auth/register", {
      email: "x@example.com",
      name: "X",
      password: PASSWORD,
    });
    expect(noInvite.status).toBe(403);
  });

  it("accepts an invite once, and only for its email", async () => {
    const { client: admin } = await setupAdmin(env.app);
    const inv = await admin.post("/api/admin/invites", { email: "bob@example.com" });
    expect(inv.status).toBe(201);
    expect(inv.body.url).toContain("/register?invite=");

    const wrongEmail = await new Client(env.app).post("/api/auth/register", {
      email: "eve@example.com",
      name: "Eve",
      password: PASSWORD,
      inviteToken: inv.body.token,
    });
    expect(wrongEmail.status).toBe(403);

    const ok = await new Client(env.app).post("/api/auth/register", {
      email: "Bob@Example.com",
      name: "Bob",
      password: PASSWORD,
      inviteToken: inv.body.token,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.user.role).toBe("member");

    const reuse = await new Client(env.app).post("/api/auth/register", {
      email: "bob@example.com",
      name: "Bob",
      password: PASSWORD,
      inviteToken: inv.body.token,
    });
    expect(reuse.status).toBe(403);
  });

  it("enforces the password policy", async () => {
    const r = await new Client(env.app).post("/api/auth/register", {
      email: "a@example.com",
      name: "A",
      password: "short",
    });
    expect(r.status).toBe(400);
  });
});

describe("sessions", () => {
  it("logs in, rejects bad passwords, and logs out", async () => {
    await setupAdmin(env.app);
    const c = new Client(env.app);
    expect((await c.post("/api/auth/login", { email: "admin@example.com", password: "wrong password!" })).status).toBe(401);
    expect((await c.post("/api/auth/login", { email: "nobody@example.com", password: PASSWORD })).status).toBe(401);

    const ok = await c.post("/api/auth/login", { email: "ADMIN@example.com", password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect((await c.get("/api/auth/me")).status).toBe(200);

    const saved = c.cookie;
    expect((await c.post("/api/auth/logout")).status).toBe(204);
    c.cookie = saved; // a logged-out session must not work even if the cookie is replayed
    expect((await c.get("/api/auth/me")).status).toBe(401);
  });

  it("rejects cookie-authenticated writes from another origin", async () => {
    const { client } = await setupAdmin(env.app);
    const r = await client.post("/api/projects", { name: "Evil" }, { origin: "https://evil.example" });
    expect(r.status).toBe(403);
    expect((await client.post("/api/projects", { name: "Fine" })).status).toBe(201);
  });

  it("changing the password signs out other sessions", async () => {
    const { client: a } = await setupAdmin(env.app);
    const b = new Client(env.app);
    await b.post("/api/auth/login", { email: "admin@example.com", password: PASSWORD });
    const r = await a.post("/api/auth/password", { currentPassword: PASSWORD, newPassword: "a brand new password" });
    expect(r.status).toBe(204);
    expect((await a.get("/api/auth/me")).status).toBe(200);
    expect((await b.get("/api/auth/me")).status).toBe(401);
  });

  it("rate-limits repeated failed logins", async () => {
    await setupAdmin(env.app);
    const c = new Client(env.app);
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await c.post("/api/auth/login", { email: "admin@example.com", password: "wrong password!" })).status;
    }
    expect(last).toBe(429);
    // Without TRUST_PROXY, a forged X-Forwarded-For must not open a fresh bucket.
    const forged = await c.post("/api/auth/login", { email: "admin@example.com", password: PASSWORD }, { "x-forwarded-for": "203.0.113.9" });
    expect(forged.status).toBe(429);
  });
});

describe("API tokens", () => {
  it("authenticates with a bearer token and honours read-only and revocation", async () => {
    const { client } = await setupAdmin(env.app);
    const full = await client.post("/api/auth/tokens", { name: "claude code" });
    expect(full.status).toBe(201);
    expect(full.body.token).toMatch(/^pdl_/);
    const ro = await client.post("/api/auth/tokens", { name: "reader", readOnly: true });

    const listed = await client.get("/api/auth/tokens");
    expect(listed.body.tokens).toHaveLength(2);
    expect(JSON.stringify(listed.body)).not.toContain(full.body.token);

    const bot = new Client(env.app, full.body.token);
    expect((await bot.post("/api/projects", { name: "Via token" })).status).toBe(201);
    // Tokens cannot mint more tokens.
    expect((await bot.post("/api/auth/tokens", { name: "nested" })).status).toBe(403);

    const reader = new Client(env.app, ro.body.token);
    expect((await reader.get("/api/projects")).body.projects).toHaveLength(1);
    expect((await reader.post("/api/projects", { name: "Nope" })).status).toBe(403);

    expect((await client.delete(`/api/auth/tokens/${full.body.id}`)).status).toBe(204);
    expect((await bot.get("/api/projects")).status).toBe(401);
    expect((await new Client(env.app, "pdl_bogus").get("/api/projects")).status).toBe(401);
  });
});

describe("user management", () => {
  it("restricts admin routes and protects the last admin", async () => {
    const { client: admin, user: adminUser } = await setupAdmin(env.app);
    const { client: bob, user: bobUser } = await addUser(env.app, admin, "bob@example.com");

    expect((await bob.get("/api/admin/users")).status).toBe(403);
    expect((await bob.post("/api/admin/invites", {})).status).toBe(403);
    expect((await bob.get("/api/admin/directory")).body.users).toHaveLength(2);

    const demote = await admin.patch(`/api/admin/users/${adminUser.id}`, { role: "member" });
    expect(demote.status).toBe(409);

    const disable = await admin.patch(`/api/admin/users/${bobUser.id}`, { disabled: true });
    expect(disable.status).toBe(200);
    expect((await bob.get("/api/auth/me")).status).toBe(401);
    const relogin = await new Client(env.app).post("/api/auth/login", { email: "bob@example.com", password: PASSWORD });
    expect(relogin.status).toBe(403);

    const audit = await admin.get("/api/admin/audit");
    expect(audit.body.entries.map((e: any) => e.action)).toContain("user.update");
  });
});

describe("email", () => {
  it("mails a single-use reset link without telling addresses apart; other mail goes only to who asked, about what they can open", async () => {
    env.cleanup();
    env = makeApp({ mail: { url: "memory:", from: "library@example.com" } });
    outbox.length = 0;
    const sent = () => new Promise((r) => setTimeout(r, 10)).then(() => outbox.map((m) => `${m.to}: ${m.subject}`));
    const { client: admin } = await setupAdmin(env.app);
    const { client: bob, user } = await addUser(env.app, admin, "bob@example.com");
    const anon = new Client(env.app);
    expect(await sent()).toEqual(["bob@example.com: Admin invited you to the Project Documents Library"]);
    outbox.length = 0;

    expect((await anon.post("/api/auth/forgot", { email: "nobody@example.com" })).status).toBe(204);
    expect(await sent()).toEqual([]);
    expect((await anon.post("/api/auth/forgot", { email: "bob@example.com" })).status).toBe(204);
    expect(await sent()).toEqual(["bob@example.com: Set a new password"]);
    const token = decodeURIComponent(/token=(\S+)/.exec(outbox[0]!.text)![1]!);
    const reset = (t: string) => anon.post("/api/auth/reset", { token: t, password: "a brand new password" });
    expect((await reset("car_wrong")).status).toBe(400);
    expect((await reset(token)).status).toBe(204);
    // The link works once, and the sessions from before are gone.
    expect((await reset(token)).status).toBe(400);
    expect((await bob.get("/api/auth/me")).status).toBe(401);
    expect((await bob.post("/api/auth/login", { email: "bob@example.com", password: "a brand new password" })).status).toBe(200);

    // A project's email is off until its reader asks for it.
    outbox.length = 0;
    await admin.post("/api/projects", { name: "Garden" });
    await admin.put(`/api/projects/garden/members/${user.id}`, { role: "viewer" });
    await admin.put("/api/projects/garden/documents/plan", { content: "Plan", type: "text" });
    const task = { title: "Order bulbs", assignee: "Bob", dueDate: new Date().toLocaleDateString("en-CA") };
    await admin.post("/api/projects/garden/documents/plan/tasks", task);
    expect(await sendReminders(env.ctx)).toBe(0);
    expect((await bob.put("/api/projects/garden/watch", { email: true })).body).toMatchObject({ project: true, email: true });
    expect(await sendReminders(env.ctx)).toBe(1);
    expect(await sendReminders(env.ctx)).toBe(0);
    await admin.put("/api/projects/garden/documents/beds", { content: "Beds", type: "text" });
    expect(await sent()).toEqual(["bob@example.com: Task due today: Order bulbs", 'bob@example.com: Admin added "beds" to Garden']);

    // Out of the project, nothing more arrives.
    await admin.delete(`/api/projects/garden/members/${user.id}`);
    await admin.put("/api/projects/garden/documents/pond", { content: "Pond", type: "text" });
    await admin.post("/api/projects/garden/documents/plan/tasks", { ...task, title: "Dig" });
    expect(await sendReminders(env.ctx)).toBe(0);
    expect(await sent()).toHaveLength(2);
  });
});
