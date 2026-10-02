import { Hono } from "hono";
import type { AppEnv } from "../env";
import { randomToken, sha256Hex } from "../lib/crypto";
import { SETTING_KEYS, audit, getSettings } from "../lib/db";
import { reliabilityStats } from "../lib/stats";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const admin = new Hono<AppEnv>();

admin.get("/overview", async (c) => {
  const [users, settings, auditLog] = await Promise.all([
    c.env.DB.prepare(
      "SELECT u.id, u.name, u.role, (SELECT COUNT(*) FROM credentials WHERE user_id = u.id) AS passkeys FROM users u ORDER BY u.created_at",
    ).all(),
    getSettings(c.env),
    c.env.DB.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 100").all(),
  ]);
  return c.json({ users: users.results, settings, audit: auditLog.results });
});

admin.get("/reliability", async (c) => c.json(await reliabilityStats(c.env)));

admin.put("/settings", async (c) => {
  const admin = c.get("user");
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const updates: [string, string][] = [];
  for (const key of SETTING_KEYS) {
    if (!(key in body)) continue;
    const n = Number(body[key]);
    if (!Number.isInteger(n) || n < 0 || n > 86400) return c.json({ error: "bad_setting", message: `${key} must be a whole number.` }, 400);
    updates.push([key, String(n)]);
  }
  if (!updates.length) return c.json({ error: "nothing_to_update" }, 400);
  await c.env.DB.batch([
    ...updates.map(([k, v]) => c.env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(k, v)),
    audit(c.env, admin.id, "settings.update", Object.fromEntries(updates)),
  ]);
  return c.json({ ok: true, settings: await getSettings(c.env) });
});

/** Create a friend (if needed) and a one-time passkey enrolment link. */
admin.post("/invites", async (c) => {
  const admin = c.get("user");
  const body = await c.req.json<{ user_id?: unknown; name?: unknown }>().catch(() => ({}) as never);
  let userId = typeof body.user_id === "string" ? body.user_id : null;
  const stmts: D1PreparedStatement[] = [];
  if (userId) {
    if (!(await c.env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId).first())) return c.json({ error: "bad_user" }, 400);
  } else {
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
    if (!name) return c.json({ error: "bad_name", message: "Give the new friend a name." }, 400);
    if (await c.env.DB.prepare("SELECT 1 FROM users WHERE name = ?").bind(name).first()) {
      return c.json({ error: "name_taken", message: "That name exists; invite the existing user instead." }, 409);
    }
    userId = crypto.randomUUID();
    stmts.push(
      c.env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, 'friend', ?)").bind(userId, name, Date.now()),
    );
  }
  const token = randomToken();
  const expires = Date.now() + INVITE_TTL_MS;
  stmts.push(
    c.env.DB.prepare("INSERT INTO invites (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)").bind(
      await sha256Hex(token),
      userId,
      expires,
      Date.now(),
    ),
    audit(c.env, admin.id, "invite.create", { user_id: userId }),
  );
  await c.env.DB.batch(stmts);
  return c.json({ url: `${c.env.ORIGIN}/#/invite/${token}`, expires_at: expires, user_id: userId }, 201);
});
