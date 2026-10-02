import type { Env, Pattern, User } from "../env";
import { audit, getDeviceState, getSettings } from "./db";

export interface RingRow {
  id: string;
  user_id: string;
  pattern: string;
  status: "pending" | "rung" | "denied" | "failed" | "lost";
  message: string | null;
  requested_at: number;
  resolved_at: number | null;
}

export type RingOutcome =
  | { ok: true; ring: RingRow }
  | { ok: false; status: 409 | 429 | 503; error: string; message: string; retry_after?: number };

/** Seconds until the global cooldown allows another ring, 0 if none. */
export async function cooldownRemaining(env: Env, cooldownSeconds: number): Promise<number> {
  const last = await env.DB.prepare(
    "SELECT MAX(requested_at) AS at FROM rings WHERE status IN ('pending', 'rung')",
  ).first<{ at: number | null }>();
  if (!last?.at) return 0;
  return Math.max(0, Math.ceil((last.at + cooldownSeconds * 1000 - Date.now()) / 1000));
}

/**
 * Backend-side rules for a ring request. Sleep mode is deliberately not checked
 * here: HA owns that decision and reports back via /api/ha/events.
 */
export async function requestRing(env: Env, user: User, pattern: Pattern): Promise<RingOutcome> {
  const settings = await getSettings(env);
  const state = await getDeviceState(env);
  if (!state.stale && state.online === false) {
    return { ok: false, status: 503, error: "offline", message: "The cowbell is offline. Even cows need Wi-Fi." };
  }

  const pending = await env.DB.prepare("SELECT 1 FROM rings WHERE status = 'pending' LIMIT 1").first();
  if (pending) return { ok: false, status: 409, error: "busy", message: "A ring is already on its way to the barn." };

  const wait = await cooldownRemaining(env, settings.cooldown_seconds);
  if (wait > 0) {
    return { ok: false, status: 429, error: "cooldown", message: `The bell is still swinging. Try again in ${wait}s.`, retry_after: wait };
  }

  const hour = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM rings WHERE user_id = ? AND requested_at > ? AND status IN ('pending', 'rung')",
  )
    .bind(user.id, Date.now() - 3600_000)
    .first<{ n: number }>();
  if ((hour?.n ?? 0) >= settings.hourly_limit) {
    return { ok: false, status: 429, error: "hourly_limit", message: "That's enough terror for one hour.", retry_after: 600 };
  }

  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at) VALUES (?, ?, ?, 'pending', ?)")
    .bind(id, user.id, pattern, Date.now())
    .run();

  let failure: string | null = null;
  try {
    const r = await fetch(env.HA_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pattern, ring_id: id }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) failure = `HA answered ${r.status}`;
  } catch (e) {
    failure = (e as Error).message || "network error";
  }

  if (failure) {
    await env.DB.batch([
      env.DB.prepare("UPDATE rings SET status = 'failed', message = ?, resolved_at = ? WHERE id = ?").bind(
        "Couldn't reach the barn.",
        Date.now(),
        id,
      ),
      audit(env, user.id, "ring.failed", { ring_id: id, pattern, failure }),
    ]);
  } else {
    await audit(env, user.id, "ring.requested", { ring_id: id, pattern }).run();
  }

  const ring = await env.DB.prepare("SELECT * FROM rings WHERE id = ?").bind(id).first<RingRow>();
  return { ok: true, ring: ring! };
}

/** Applies HA's verdict. Only pending rings can be resolved. */
export async function resolveRing(env: Env, ringId: string, status: "rung" | "denied", message: string | null): Promise<boolean> {
  const res = await env.DB.prepare("UPDATE rings SET status = ?, message = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
    .bind(status, message, Date.now(), ringId)
    .run();
  return res.meta.changes === 1;
}
