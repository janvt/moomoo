import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { isReaction, type AppEnv } from "../env";
import { randomToken, sha256Hex } from "../lib/crypto";
import { SETTING_KEYS, audit, getSettings } from "../lib/db";
import { afterActivity } from "../lib/activity";
import { notifyReaction } from "../lib/push";
import { setReaction } from "../lib/reactions";
import { cleanNote } from "../lib/rings";
import { SESSION_COOKIE } from "../lib/session";
import { reliabilityStats } from "../lib/stats";
import { trophyBarn } from "../lib/trophies";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// An unused admin invite is an admin-level bearer token, so it lives much shorter.
const ADMIN_INVITE_TTL_MS = 24 * 60 * 60 * 1000;

export const admin = new Hono<AppEnv>();

admin.get("/overview", async (c) => {
  const now = Date.now();
  const [users, creds, settings, auditLog] = await Promise.all([
    c.env.DB.prepare(
      `SELECT u.id, u.name, u.role,
         (SELECT COUNT(*) FROM sessions WHERE user_id = u.id AND expires_at > ?1) AS sessions,
         (SELECT COUNT(*) FROM invites WHERE user_id = u.id AND used_at IS NULL AND expires_at > ?1) AS open_invites,
         (SELECT COUNT(*) FROM push_subscriptions WHERE user_id = u.id) AS push_devices,
         (SELECT COUNT(*) FROM user_achievements WHERE user_id = u.id) AS trophies
       FROM users u ORDER BY u.created_at`,
    )
      .bind(now)
      .all<{ id: string; name: string; role: string; sessions: number; open_invites: number; push_devices: number; trophies: number }>(),
    c.env.DB.prepare("SELECT id, user_id, created_at, last_used_at FROM credentials ORDER BY created_at").all<{
      id: string;
      user_id: string;
      created_at: number;
      last_used_at: number | null;
    }>(),
    getSettings(c.env),
    c.env.DB.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 100").all(),
  ]);
  const me = c.get("user");
  return c.json({
    users: users.results.map((u) => {
      const passkeys = creds.results.filter((k) => k.user_id === u.id).map(({ user_id, ...k }) => k);
      return { ...u, is_me: u.id === me.id, passkeys };
    }),
    settings,
    audit: auditLog.results,
  });
});

// ---------- revoking access ----------

async function targetUser(c: Context<AppEnv>) {
  return c.env.DB.prepare("SELECT id, name, role FROM users WHERE id = ?")
    .bind(c.req.param("id"))
    .first<{ id: string; name: string; role: string }>();
}

/** Hash of the caller's own session, so revoking your own sessions keeps you logged in here. */
async function currentSessionHash(c: Context<AppEnv>) {
  return sha256Hex(getCookie(c, SESSION_COOKIE) ?? "");
}

const signOutAll = async (c: Context<AppEnv>, userId: string) =>
  c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").bind(userId, await currentSessionHash(c));
const cancelInvites = (c: Context<AppEnv>, userId: string) =>
  c.env.DB.prepare("UPDATE invites SET expires_at = ? WHERE user_id = ? AND used_at IS NULL AND expires_at > ?").bind(
    Date.now(),
    userId,
    Date.now(),
  );

/** Sign a user out of every device (except the admin's own current session). */
admin.post("/users/:id/sessions/revoke", async (c) => {
  const user = await targetUser(c);
  if (!user) return c.json({ error: "not_found" }, 404);
  const [res] = await c.env.DB.batch([
    await signOutAll(c, user.id),
    audit(c.env, c.get("user").id, "sessions.revoke", { user_id: user.id }),
  ]);
  return c.json({ ok: true, revoked: res.meta.changes });
});

/** Make every unused invite link for a user stop working. */
admin.post("/users/:id/invites/cancel", async (c) => {
  const user = await targetUser(c);
  if (!user) return c.json({ error: "not_found" }, 404);
  const [res] = await c.env.DB.batch([cancelInvites(c, user.id), audit(c.env, c.get("user").id, "invites.cancel", { user_id: user.id })]);
  return c.json({ ok: true, cancelled: res.meta.changes });
});

/** Lost phone: delete all passkeys, sessions and open invites. Not allowed on yourself. */
admin.post("/users/:id/lockout", async (c) => {
  const user = await targetUser(c);
  if (!user) return c.json({ error: "not_found" }, 404);
  if (user.id === c.get("user").id) return c.json({ error: "self", message: "You can't lock yourself out." }, 400);
  const [creds, sessions, invites] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM credentials WHERE user_id = ?").bind(user.id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
    cancelInvites(c, user.id),
    c.env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").bind(user.id),
    audit(c.env, c.get("user").id, "user.lockout", { user_id: user.id }),
  ]);
  return c.json({ ok: true, passkeys: creds.meta.changes, sessions: sessions.meta.changes, invites: invites.meta.changes });
});

/** Delete one passkey. Your own last passkey can't go, or nobody could log in as admin. */
admin.delete("/credentials/:id", async (c) => {
  const me = c.get("user");
  const cred = await c.env.DB.prepare("SELECT id, user_id FROM credentials WHERE id = ?")
    .bind(c.req.param("id"))
    .first<{ id: string; user_id: string }>();
  if (!cred) return c.json({ error: "not_found" }, 404);
  if (cred.user_id === me.id) {
    const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?").bind(me.id).first<{ n: number }>();
    if ((n?.n ?? 0) <= 1) return c.json({ error: "last_passkey", message: "That's your only passkey. Add another one first." }, 400);
  }
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM credentials WHERE id = ?").bind(cred.id),
    audit(c.env, me.id, "passkey.delete", { user_id: cred.user_id, credential: cred.id }),
  ]);
  return c.json({ ok: true });
});

/** Jan's reaction on a friend's ring, with an optional `text`; `reaction: null` clears both. */
admin.put("/rings/:id/reaction", async (c) => {
  const { reaction, text: rawText } = await c.req
    .json<{ reaction?: unknown; text?: unknown }>()
    .catch(() => ({ reaction: undefined, text: undefined }));
  if (reaction !== null && !isReaction(reaction)) return c.json({ error: "bad_reaction", message: "Unknown reaction." }, 400);
  if (rawText !== undefined && rawText !== null && typeof rawText !== "string")
    return c.json({ error: "bad_text", message: "The comment must be text." }, 400);
  // Absent keeps the comment that's there; "" or null removes it.
  const text = rawText === undefined ? undefined : cleanNote(rawText);
  const out = await setReaction(c.env, c.req.param("id"), reaction, c.get("user").id, text);
  if (!out.ok) return c.json({ error: out.error, message: out.message }, out.status);
  // Reaction push first, then a promotion/demotion push if her title changed.
  c.executionCtx.waitUntil(
    (reaction ? notifyReaction(c.env, c.req.param("id"), reaction) : Promise.resolve()).then(() => afterActivity(c.env, out.ownerId)),
  );
  return c.json({ ok: true, reaction, text: reaction ? (text ?? null) : null });
});

/** Every friend's Viehschau. `?reveal=1` also names secrets she hasn't earned. */
admin.get("/viehschau", async (c) => {
  const reveal = c.req.query("reveal") === "1";
  const { results } = await c.env.DB.prepare("SELECT id, name FROM users WHERE role = 'friend' ORDER BY created_at").all<{ id: string; name: string }>();
  const friends = await Promise.all(results.map(async (f) => ({ ...f, ...(await trophyBarn(c.env, f.id, Date.now(), reveal)) })));
  return c.json({ friends });
});

/**
 * Re-check every friend's title and rosettes now, instead of waiting for the
 * hourly cron (e.g. right after deploying new achievements). Unlocks are
 * permanent, so this only ever adds; new ones are pushed as usual.
 */
admin.post("/viehschau/recompute", async (c) => {
  const now = Date.now();
  const { results } = await c.env.DB.prepare("SELECT id, name FROM users WHERE role = 'friend' ORDER BY created_at").all<{ id: string; name: string }>();
  const friends = [];
  for (const f of results) friends.push({ ...f, unlocked: await afterActivity(c.env, f.id, now) });
  const total = friends.reduce((n, f) => n + f.unlocked.length, 0);
  await audit(c.env, c.get("user").id, "achievements.recompute", { friends: friends.length, unlocked: total }).run();
  return c.json({ ok: true, friends, unlocked: total });
});

admin.get("/reliability", async (c) => c.json(await reliabilityStats(c.env)));

admin.put("/settings", async (c) => {
  const admin = c.get("user");
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const updates: [string, string][] = [];
  for (const key of SETTING_KEYS) {
    if (!(key in body)) continue;
    const n = Number(body[key]);
    // HA plays medleys of at most 20 rings.
    const max = key === "wake_queue_max" ? 20 : 86400;
    if (!Number.isInteger(n) || n < 0 || n > max) return c.json({ error: "bad_setting", message: `${key} must be a whole number from 0 to ${max}.` }, 400);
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
  let role = "friend";
  const stmts: D1PreparedStatement[] = [];
  if (userId) {
    const existing = await c.env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(userId).first<{ role: string }>();
    if (!existing) return c.json({ error: "bad_user" }, 400);
    role = existing.role;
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
  const expires = Date.now() + (role === "admin" ? ADMIN_INVITE_TTL_MS : INVITE_TTL_MS);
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
