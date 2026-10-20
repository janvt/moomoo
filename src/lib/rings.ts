import type { Env, Pattern, User } from "../env";
import { ringSignature } from "./crypto";
import { audit, getDeviceState, getSettings } from "./db";
import { compileRhythm, rhythmPattern, type Tap } from "./rhythm";

/** A profile, or one of her tap rhythms. */
export type RingPattern = Pattern | "rhythm";

export interface RingRow {
  id: string;
  user_id: string;
  pattern: string;
  status: "pending" | "rung" | "denied" | "failed" | "lost";
  message: string | null;
  reason: string | null;
  requested_at: number;
  resolved_at: number | null;
}

type Refusal = { ok: false; status: 409 | 429 | 503; error: string; message: string; retry_after?: number };
export type RingOutcome = { ok: true; ring: RingRow } | Refusal;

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
 * Refusals are written to the audit log so they show up in the stats.
 */
export const NOTE_MAX = 140;

/**
 * Cleans her optional note: no control characters, line breaks or invisible
 * direction tricks, whitespace collapsed, at most `max` (NOTE_MAX) code points. Empty → null.
 */
export function cleanNote(raw: unknown, max = NOTE_MAX): string | null {
  if (typeof raw !== "string") return null;
  // Control characters, line/paragraph separators, zero-width spaces and bidi overrides
  // go; the zero-width joiner stays, so emoji like 🏳️‍🌈 survive.
  const text = raw
    .replace(/[\p{Cc}\u2028\u2029\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text ? [...text].slice(0, max).join("") : null;
}

export async function requestRing(
  env: Env,
  user: User,
  pattern: RingPattern,
  note: string | null = null,
  taps: Tap[] | null = null,
): Promise<RingOutcome> {
  const refusal = await checkRing(env, user);
  if (refusal) {
    await audit(env, user.id, "ring.refused", { pattern, reason: refusal.error }).run();
    return refusal;
  }
  return sendRing(env, user, pattern, note, taps);
}

async function checkRing(env: Env, user: User): Promise<Refusal | null> {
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
  return null;
}

/**
 * Signed webhook call to HA. HA rejects calls without a valid, fresh signature,
 * so the URL alone isn't enough. Returns a failure description, or null.
 */
export async function callHa(env: Env, pattern: string, ringId: string, extra: Record<string, unknown> = {}): Promise<string | null> {
  try {
    if (!env.HA_RING_SECRET) throw new Error("HA_RING_SECRET is not set");
    const ts = Math.floor(Date.now() / 1000);
    const sig = await ringSignature(env.HA_RING_SECRET, ts, pattern, ringId);
    const r = await fetch(env.HA_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pattern, ring_id: ringId, ts, sig, ...extra }),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok ? null : `HA answered ${r.status}`;
  } catch (e) {
    return (e as Error).message || "network error";
  }
}

async function sendRing(env: Env, user: User, pattern: RingPattern, note: string | null, taps: Tap[] | null): Promise<RingOutcome> {
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, note, rhythm) VALUES (?, ?, ?, 'pending', ?, ?, ?)")
    .bind(id, user.id, pattern, Date.now(), note, taps ? JSON.stringify(taps) : null)
    .run();

  // A rhythm travels as its compiled swings, inside the signed pattern, so they
  // can't be changed on the way.
  const haPattern = pattern === "rhythm" && taps ? rhythmPattern(compileRhythm(taps)) : pattern;
  // `from`, `notify` and `note` only shape HA's notification to Jan (friends' rings
  // get one, with reaction buttons); they're display data, outside the signature.
  const failure = await callHa(env, haPattern, id, { from: user.name, notify: user.role === "friend", ...(note ? { note } : {}) });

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

/**
 * Applies HA's verdict. Only pending rings can be resolved. A ring denied because
 * Jan is asleep joins the wake-up queue (up to wake_queue_max). A verdict for a
 * wake-up medley id is handled by resolveMedley.
 */
export async function resolveRing(
  env: Env,
  ringId: string,
  status: "rung" | "denied",
  message: string | null,
  reason: string | null = null,
): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE rings SET status = ?, message = ?, reason = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(status, message, reason, Date.now(), ringId)
    .run();
  if (res.meta.changes !== 1) return resolveMedley(env, ringId, status, message);

  // Jan asleep or out: the ring waits in the queue and plays in a medley once
  // he's awake and home.
  if (status === "denied" && (reason === "asleep" || reason === "away")) {
    const { wake_queue_max } = await getSettings(env);
    const note = reason === "asleep" ? "Queued for when Jan wakes up ⏰" : "Queued for when Jan gets home 🏠";
    // Joins the queue only while there's room; atomic, so concurrent denials can't overfill it.
    await env.DB.prepare(
      `UPDATE rings SET queued = 1, message = COALESCE(message || ' ', '') || ?3
       WHERE id = ?1 AND (SELECT COUNT(*) FROM rings WHERE queued = 1) < ?2`,
    )
      .bind(ringId, wake_queue_max, note)
      .run();
  }
  return true;
}

/**
 * HA's verdict on a whole medley: "rung" means it started playing (each ring is
 * then confirmed via medley_progress); "denied" fails all of its rings.
 */
async function resolveMedley(env: Env, medleyId: string, status: "rung" | "denied", message: string | null): Promise<boolean> {
  const stmt =
    status === "rung"
      ? // Started: give it time to play all rings before treating leftovers as lost.
        env.DB.prepare("UPDATE rings SET medley_sent_at = ? WHERE medley_id = ? AND queued = 1").bind(Date.now(), medleyId)
      : env.DB.prepare(
          `UPDATE rings SET status = 'failed', queued = NULL, medley_id = NULL, medley_sent_at = NULL, resolved_at = ?1,
             message = 'Wake-up medley denied' || COALESCE(': ' || ?2, '.')
           WHERE medley_id = ?3 AND queued = 1`,
        ).bind(Date.now(), message, medleyId);
  const res = await stmt.run();
  return res.meta.changes > 0;
}
