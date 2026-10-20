import { PATTERNS, type Env, type Pattern } from "../env";
import { audit, getDeviceState, getSettings } from "./db";
import { pushToUser } from "./push";
import { callHa } from "./rings";
import { compileRhythm, parseTaps, rhythmPattern } from "./rhythm";

/** A medley HA hasn't finished in this long gets its unplayed rings back in the queue. */
const MEDLEY_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Plays the queue (rings tried while Jan slept or was out) as one medley once
 * he's awake, home and the bell is online. Safe to call often (state pushes,
 * page loads, cron): it does nothing unless there's a queue, no medley in
 * flight and no ring pending. An unknown home state doesn't block it.
 */
export async function maybePlayWakeQueue(env: Env): Promise<string | null> {
  const [settings, state] = await Promise.all([getSettings(env), getDeviceState(env)]);
  if (!settings.wake_queue_max || state.stale || state.sleep !== false || state.home === false || state.online === false) return null;
  const now = Date.now();

  // A medley HA never finished: unplayed rings go back in the queue.
  await env.DB.prepare("UPDATE rings SET medley_id = NULL, medley_sent_at = NULL WHERE queued = 1 AND medley_id IS NOT NULL AND medley_sent_at < ?")
    .bind(now - MEDLEY_TIMEOUT_MS)
    .run();
  if (await env.DB.prepare("SELECT 1 FROM rings WHERE status = 'pending' LIMIT 1").first()) return null;

  // Claim the queue in one statement, so two triggers at once can't start two medleys.
  const medleyId = crypto.randomUUID();
  const claim = await env.DB.prepare(
    `UPDATE rings SET medley_id = ?1, medley_sent_at = ?2
     WHERE id IN (SELECT id FROM rings WHERE queued = 1 AND medley_id IS NULL ORDER BY requested_at LIMIT ?3)
       AND NOT EXISTS (SELECT 1 FROM rings WHERE queued = 1 AND medley_id IS NOT NULL)`,
  )
    .bind(medleyId, now, settings.wake_queue_max)
    .run();
  if (!claim.meta.changes) return null;

  const { results } = await env.DB.prepare("SELECT pattern, rhythm FROM rings WHERE medley_id = ? ORDER BY requested_at")
    .bind(medleyId)
    .all<{ pattern: string; rhythm: string | null }>();
  // Items are separated by ";" since a tap rhythm ("rhythm:amp-gap,…") has commas.
  // The list is part of the signed pattern, so it can't be tampered with.
  const pattern = `medley:${results.map(medleyItem).join(";")}`;
  const failure = await callHa(env, pattern, medleyId);
  if (failure) {
    await env.DB.prepare("UPDATE rings SET medley_id = NULL, medley_sent_at = NULL WHERE medley_id = ?").bind(medleyId).run();
    console.warn("wake-up medley failed", failure);
    return null;
  }
  await audit(env, null, "medley.start", { medley_id: medleyId, pattern }).run();
  return medleyId;
}

/** One medley item: the profile name, or a tap rhythm compiled into its swings. */
function medleyItem(r: { pattern: string; rhythm: string | null }) {
  if (r.pattern !== "rhythm") return r.pattern;
  let taps = null;
  try {
    taps = parseTaps(JSON.parse(r.rhythm ?? "null"));
  } catch {}
  // A stored rhythm is always valid; if not, a soft two-tap stand-in keeps the medley's order.
  return rhythmPattern(compileRhythm(taps ?? [{ t: 0, d: 0 }, { t: 500, d: 0 }]));
}

/**
 * HA just played ring `index` of a medley: mark that ring as rung now and tell
 * whoever queued it. Rings queued while Jan was out say "home", the rest "up".
 */
export async function medleyProgress(env: Env, medleyId: string, index: number, loudness: number | null = null): Promise<boolean> {
  const { results } = await env.DB.prepare("SELECT id, user_id, pattern, reason FROM rings WHERE medley_id = ? ORDER BY requested_at")
    .bind(medleyId)
    .all<{ id: string; user_id: string; pattern: string; reason: string | null }>();
  const ring = results[index];
  if (!ring) return false;
  const away = ring.reason === "away";
  const res = await env.DB.prepare("UPDATE rings SET status = 'rung', queued = NULL, resolved_at = ?, loudness = ?, message = ? WHERE id = ? AND queued = 1")
    .bind(Date.now(), loudness, away ? "Played when Jan got home 🏠" : "Played in the wake-up medley ⏰", ring.id)
    .run();
  if (res.meta.changes !== 1) return false;
  const label = ring.pattern === "rhythm" ? "tap rhythm" : (PATTERNS[ring.pattern as Pattern]?.label.toLowerCase() ?? ring.pattern);
  await pushToUser(env, ring.user_id, {
    title: away ? "MooMoo 🏠" : "MooMoo ⏰",
    body: `${away ? "Jan's home!" : "Jan's up!"} Your ${label} ring just played (${index + 1} of ${results.length}).`,
    tag: `medley-${ring.id}`,
    url: "/",
  });
  return true;
}
