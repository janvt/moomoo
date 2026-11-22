import { Hono } from "hono";
import { PATTERNS, isPattern, type AppEnv } from "../env";
import { getDeviceState, getHaStatus, getSettings, sweep } from "../lib/db";
import { cleanNote, cooldownRemaining, requestRing, type RingRow } from "../lib/rings";
import { afterActivity } from "../lib/activity";
import { ringStats } from "../lib/stats";
import { trophyBarn } from "../lib/trophies";
import { maybePlayWakeQueue } from "../lib/wakequeue";
import { RHYTHM, parseTaps } from "../lib/rhythm";

export const api = new Hono<AppEnv>();

/** Page size for list endpoints: a whole number in 1..200, 50 when missing or invalid. */
export function clampLimit(raw: string | undefined, fallback = 50, max = 200): number {
  const n = Number(raw);
  if (raw === undefined || raw === "" || !Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(Math.trunc(n), max));
}

api.get("/me", async (c) => {
  await sweep(c.env);
  // Picks up a wake-up queue a missed state push or a failed medley left behind.
  c.executionCtx.waitUntil(maybePlayWakeQueue(c.env));
  const user = c.get("user");
  const settings = await getSettings(c.env);
  const [state, cooldown, pending, unseen, newTrophies] = await Promise.all([
    getDeviceState(c.env),
    cooldownRemaining(c.env, settings.cooldown_seconds),
    c.env.DB.prepare("SELECT * FROM rings WHERE status = 'pending' ORDER BY requested_at DESC LIMIT 1").first<RingRow>(),
    // Jan's newest reaction on her rings that she hasn't seen yet (plays the emoji storm).
    c.env.DB.prepare(
      `SELECT r.id AS ring_id, r.pattern, r.reaction, r.reaction_text, r.reacted_at FROM rings r JOIN users u ON u.id = r.user_id
       WHERE r.user_id = ? AND r.reaction IS NOT NULL AND r.reacted_at > COALESCE(u.reactions_seen_at, 0)
       ORDER BY r.reacted_at DESC LIMIT 1`,
    )
      .bind(user.id)
      .first<{ ring_id: string; pattern: string; reaction: string; reaction_text: string | null; reacted_at: number }>(),
    c.env.DB.prepare("SELECT achievement_id FROM user_achievements WHERE user_id = ? AND seen_at IS NULL ORDER BY unlocked_at")
      .bind(user.id)
      .all<{ achievement_id: string }>(),
  ]);
  return c.json({
    user,
    patterns: Object.entries(PATTERNS).map(([id, p]) => ({ id, ...p })),
    state,
    ha: await getHaStatus(c.env, state),
    cooldown_seconds: cooldown,
    pending_ring: pending,
    unseen_reaction: unseen,
    // Achievements her page hasn't celebrated yet (🎀 storm).
    unseen_achievements: newTrophies.results.map((r) => r.achievement_id),
    // Changes with every deploy; open pages reload when it does.
    version: c.env.CF_VERSION_METADATA?.id ?? "dev",
  });
});

api.post("/ring", async (c) => {
  const body = await c.req.json<{ pattern?: unknown; note?: unknown }>().catch(() => ({}) as never);
  if (!isPattern(body.pattern)) return c.json({ error: "bad_pattern", message: "The cow doesn't know that one." }, 400);
  const out = await requestRing(c.env, c.get("user"), body.pattern, cleanNote(body.note));
  // Any attempt counts: refusals, notes and failures feed achievements too.
  c.executionCtx.waitUntil(afterActivity(c.env, c.get("user").id));
  if (!out.ok) {
    if (out.retry_after) c.header("Retry-After", String(out.retry_after));
    return c.json({ error: out.error, message: out.message, retry_after: out.retry_after }, out.status);
  }
  return c.json({ ring: out.ring }, 202);
});

/** Her tap rhythm: [{t, d}] taps (ms since the first, ms held), up to 40 within 15 s. */
api.post("/ring/rhythm", async (c) => {
  const body = await c.req.json<{ taps?: unknown; note?: unknown }>().catch(() => ({}) as never);
  const taps = parseTaps(body.taps);
  if (!taps) {
    return c.json({ error: "bad_rhythm", message: `The cow needs 2 to ${RHYTHM.maxHits} taps within ${RHYTHM.maxSpanMs / 1000} seconds.` }, 400);
  }
  const out = await requestRing(c.env, c.get("user"), "rhythm", cleanNote(body.note), taps);
  c.executionCtx.waitUntil(afterActivity(c.env, c.get("user").id));
  if (!out.ok) {
    if (out.retry_after) c.header("Retry-After", String(out.retry_after));
    return c.json({ error: out.error, message: out.message, retry_after: out.retry_after }, out.status);
  }
  return c.json({ ring: out.ring }, 202);
});

api.get("/rings/:id", async (c) => {
  await sweep(c.env);
  const user = c.get("user");
  const ring = await c.env.DB.prepare("SELECT * FROM rings WHERE id = ?").bind(c.req.param("id")).first<RingRow>();
  if (!ring || (ring.user_id !== user.id && user.role !== "admin")) return c.json({ error: "not_found" }, 404);
  return c.json({ ring });
});

/** Ring history. Friends see their own reign of terror; Jan sees everyone's. */
api.get("/rings", async (c) => {
  const user = c.get("user");
  const limit = clampLimit(c.req.query("limit"));
  const q =
    user.role === "admin"
      ? c.env.DB.prepare(
          "SELECT r.*, u.name AS user_name, u.role AS user_role FROM rings r JOIN users u ON u.id = r.user_id ORDER BY requested_at DESC LIMIT ?",
        ).bind(limit)
      : c.env.DB.prepare("SELECT * FROM rings WHERE user_id = ? ORDER BY requested_at DESC LIMIT ?").bind(user.id, limit);
  const { results } = await q.all();
  return c.json({ rings: results });
});

/** Fun stats. Friends get their own; Jan gets everyone's. */
api.get("/stats", async (c) => {
  const user = c.get("user");
  return c.json(await ringStats(c.env, user.role === "admin" ? null : user.id));
});

/** The page played the emoji storm: everything up to this reaction is seen. */
api.post("/reactions/seen", async (c) => {
  const { reacted_at } = await c.req.json<{ reacted_at?: unknown }>().catch(() => ({ reacted_at: undefined }));
  if (typeof reacted_at !== "number" || !Number.isFinite(reacted_at)) return c.json({ error: "bad_request" }, 400);
  // Never in the future, so a bad client can't mute storms that haven't happened yet.
  await c.env.DB.prepare("UPDATE users SET reactions_seen_at = MAX(COALESCE(reactions_seen_at, 0), MIN(?, ?)) WHERE id = ?")
    .bind(reacted_at, Date.now(), c.get("user").id)
    .run();
  return c.json({ ok: true });
});

/** The Viehschau: every achievement, locked secrets hidden. */
api.get("/achievements", async (c) => c.json(await trophyBarn(c.env, c.get("user").id)));

/** Her page celebrated these: don't storm them again. */
api.post("/achievements/seen", async (c) => {
  const { ids } = await c.req.json<{ ids?: unknown }>().catch(() => ({ ids: undefined }));
  if (!Array.isArray(ids) || ids.length > 100 || !ids.every((i) => typeof i === "string")) return c.json({ error: "bad_request" }, 400);
  if (ids.length) {
    await c.env.DB.prepare(
      `UPDATE user_achievements SET seen_at = ? WHERE user_id = ? AND seen_at IS NULL AND achievement_id IN (${ids.map(() => "?").join(",")})`,
    )
      .bind(Date.now(), c.get("user").id, ...ids)
      .run();
  }
  return c.json({ ok: true });
});
