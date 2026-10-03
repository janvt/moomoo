import { Hono } from "hono";
import { PATTERNS, isPattern, type AppEnv } from "../env";
import { getDeviceState, getHaStatus, getSettings, sweep } from "../lib/db";
import { cleanNote, cooldownRemaining, requestRing, type RingRow } from "../lib/rings";
import { ringStats } from "../lib/stats";
import { maybePlayWakeQueue } from "../lib/wakequeue";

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
  const [state, cooldown, pending] = await Promise.all([
    getDeviceState(c.env),
    cooldownRemaining(c.env, settings.cooldown_seconds),
    c.env.DB.prepare("SELECT * FROM rings WHERE status = 'pending' ORDER BY requested_at DESC LIMIT 1").first<RingRow>(),
  ]);
  return c.json({
    user,
    patterns: Object.entries(PATTERNS).map(([id, p]) => ({ id, ...p })),
    state,
    ha: await getHaStatus(c.env, state),
    cooldown_seconds: cooldown,
    pending_ring: pending,
    // Changes with every deploy; open pages reload when it does.
    version: c.env.CF_VERSION_METADATA?.id ?? "dev",
  });
});

api.post("/ring", async (c) => {
  const body = await c.req.json<{ pattern?: unknown; note?: unknown }>().catch(() => ({}) as never);
  if (!isPattern(body.pattern)) return c.json({ error: "bad_pattern", message: "The cow doesn't know that one." }, 400);
  const out = await requestRing(c.env, c.get("user"), body.pattern, cleanNote(body.note));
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
