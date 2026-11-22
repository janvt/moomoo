import { Hono } from "hono";
import { isReaction, type AppEnv } from "../env";
import { haSignature, sha256Hex, timingSafeEqual } from "../lib/crypto";
import { STATE_STALE_MS, audit } from "../lib/db";
import { afterActivity } from "../lib/activity";
import { notifyReaction } from "../lib/push";
import { setReaction } from "../lib/reactions";
import { cleanNote, resolveRing } from "../lib/rings";
import { maybePlayWakeQueue, medleyProgress } from "../lib/wakequeue";

/** Accept pushes signed within this window either side of now. */
export const REPLAY_WINDOW_S = 300;
const MAX_BODY = 4096;
const MUTE_REASON_MAX = 100;

export const ha = new Hono<AppEnv>();

type StateEvent = { type: "state"; sleep?: unknown; home?: unknown; muted?: unknown; mute_reason?: unknown; online?: unknown };
type MedleyProgressEvent = { type: "medley_progress"; medley_id?: unknown; index?: unknown; loudness?: unknown };
type RingLoudnessEvent = { type: "ring_loudness"; ring_id?: unknown; loudness?: unknown };

/** dB SPL from the bell's microphone, or null when absent or implausible. */
const loudnessOf = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 200 ? Math.round(v * 10) / 10 : null);
type ReactionEvent = { type: "reaction"; ring_id?: unknown; reaction?: unknown; text?: unknown };
type RingResultEvent = { type: "ring_result"; ring_id?: unknown; status?: unknown; message?: unknown; reason?: unknown };

/**
 * Single ingest endpoint for Home Assistant. Auth: X-MooMoo-Timestamp (unix
 * seconds) and X-MooMoo-Signature (see haSignature). Each signature is
 * accepted once.
 */
ha.post("/events", async (c) => {
  const ts = c.req.header("X-MooMoo-Timestamp") ?? "";
  const sig = (c.req.header("X-MooMoo-Signature") ?? "").toLowerCase();
  const raw = new Uint8Array(await c.req.arrayBuffer());
  if (raw.length > MAX_BODY) return c.json({ error: "too_large" }, 413);
  if (!/^\d{1,12}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > REPLAY_WINDOW_S) {
    console.warn("ha ingest rejected: bad_timestamp", { ts, skew_s: Math.round(Date.now() / 1000 - Number(ts)) });
    return c.json({ error: "bad_timestamp" }, 401);
  }
  if (!/^[0-9a-f]{64}$/.test(sig) || !timingSafeEqual(sig, await haSignature(c.env.HA_INGEST_SECRET, ts, raw))) {
    // Never log the signature or secret; the body digest lets you compare against HA's side.
    console.warn("ha ingest rejected: bad_signature", { sig_format_ok: /^[0-9a-f]{64}$/.test(sig), body_sha256: await sha256Hex(raw) });
    return c.json({ error: "bad_signature" }, 401);
  }
  const fresh = await c.env.DB.prepare("INSERT OR IGNORE INTO ingest_nonces (signature, expires_at) VALUES (?, ?)")
    .bind(sig, Date.now() + 2 * REPLAY_WINDOW_S * 1000)
    .run();
  if (fresh.meta.changes !== 1) return c.json({ error: "replay" }, 409);

  let event: StateEvent | RingResultEvent | ReactionEvent | MedleyProgressEvent | RingLoudnessEvent;
  try {
    event = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return c.json({ error: "bad_json" }, 400);
  }

  if (event?.type === "state") {
    const e = event as StateEvent;
    const bool = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : null);
    const now = Date.now();
    const prev = await c.env.DB.prepare("SELECT updated_at FROM device_state WHERE id = 1").first<{ updated_at: number | null }>();
    // Fields HA couldn't determine (null) keep their previous value. An empty reason clears it.
    const hasReason = typeof e.mute_reason === "string";
    const stmts = [
      c.env.DB.prepare(
        `UPDATE device_state SET sleep = COALESCE(?1, sleep), online = COALESCE(?2, online), home = COALESCE(?4, home), muted = COALESCE(?5, muted),
         mute_reason = CASE WHEN ?6 THEN ?7 ELSE mute_reason END, updated_at = ?3 WHERE id = 1`,
      ).bind(bool(e.sleep), bool(e.online), now, bool(e.home), bool(e.muted), hasReason ? 1 : 0, hasReason ? cleanNote(e.mute_reason, MUTE_REASON_MAX) : null),
    ];
    // HA was quiet long enough to count as down: record the outage for the stats.
    if (prev?.updated_at && now - prev.updated_at > STATE_STALE_MS) {
      stmts.push(audit(c.env, null, "ha.back", { quiet_since: prev.updated_at, gap_ms: now - prev.updated_at }));
    }
    await c.env.DB.batch(stmts);
    // Jan woke up or came home (or the bell came back): play the queue if he's awake and home.
    if (e.sleep === false || e.home === true) c.executionCtx.waitUntil(maybePlayWakeQueue(c.env));
    return c.json({ ok: true });
  }

  if (event?.type === "ring_result") {
    const e = event as RingResultEvent;
    if (typeof e.ring_id !== "string" || (e.status !== "rung" && e.status !== "denied")) {
      return c.json({ error: "bad_event" }, 400);
    }
    const message = typeof e.message === "string" && e.message ? e.message.slice(0, 280) : null;
    const reason = typeof e.reason === "string" && /^[a-z_]{1,32}$/.test(e.reason) ? e.reason : null;
    const updated = await resolveRing(c.env, e.ring_id, e.status, message, reason);
    // A ring that rang (or a try while Jan slept) moves her Reign of Terror factor.
    if (updated) {
      const owner = await c.env.DB.prepare("SELECT user_id FROM rings WHERE id = ?").bind(e.ring_id).first<{ user_id: string }>();
      if (owner) c.executionCtx.waitUntil(afterActivity(c.env, owner.user_id));
    }
    await audit(c.env, null, `ring.${e.status}`, { ring_id: e.ring_id, message, reason, applied: updated }).run();
    return c.json({ ok: true, applied: updated });
  }

  // HA just played one ring of a wake-up medley.
  if (event?.type === "medley_progress") {
    const e = event as MedleyProgressEvent;
    if (typeof e.medley_id !== "string" || !Number.isInteger(e.index) || (e.index as number) < 0 || (e.index as number) > 50) {
      return c.json({ error: "bad_event" }, 400);
    }
    const applied = await medleyProgress(c.env, e.medley_id, e.index as number, loudnessOf(e.loudness));
    if (applied) {
      const owner = await c.env.DB.prepare("SELECT user_id FROM rings WHERE medley_id = ? ORDER BY requested_at LIMIT 1 OFFSET ?")
        .bind(e.medley_id, e.index)
        .first<{ user_id: string }>();
      if (owner) c.executionCtx.waitUntil(afterActivity(c.env, owner.user_id));
    }
    return c.json({ ok: true, applied });
  }

  // The bell has stopped: how loud the ring was, from the bell's microphone.
  // Arrives after its ring_result, so it only fills in rings that rang.
  if (event?.type === "ring_loudness") {
    const e = event as RingLoudnessEvent;
    const loudness = loudnessOf(e.loudness);
    if (typeof e.ring_id !== "string" || loudness === null) return c.json({ error: "bad_event" }, 400);
    const res = await c.env.DB.prepare("UPDATE rings SET loudness = ? WHERE id = ? AND status = 'rung'").bind(loudness, e.ring_id).run();
    const applied = res.meta.changes === 1;
    if (applied) {
      const owner = await c.env.DB.prepare("SELECT user_id FROM rings WHERE id = ?").bind(e.ring_id).first<{ user_id: string }>();
      if (owner) c.executionCtx.waitUntil(afterActivity(c.env, owner.user_id));
    }
    return c.json({ ok: true, applied });
  }

  // Jan tapped a reaction, or typed into Reply, on HA's "she rang" notification.
  if (event?.type === "reaction") {
    const e = event as ReactionEvent;
    if (typeof e.ring_id !== "string") return c.json({ error: "bad_event" }, 400);
    // Without `text` the comment stays as it was. HA's templates turn a reply like
    // "42" or "true" into a number or boolean on the way, so those count as text too.
    const text =
      typeof e.text === "string" || typeof e.text === "number" || typeof e.text === "boolean" ? cleanNote(String(e.text)) : undefined;
    // A Reply comes without an emoji: it keeps the one Jan already picked, ❤️ if none.
    let reaction: unknown = e.reaction;
    if (reaction === undefined && text) {
      const ring = await c.env.DB.prepare("SELECT reaction FROM rings WHERE id = ?").bind(e.ring_id).first<{ reaction: string | null }>();
      reaction = ring?.reaction ?? "heart";
    }
    if (!isReaction(reaction)) return c.json({ error: "bad_event" }, 400);
    const admin = await c.env.DB.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").first<{ id: string }>();
    const out = await setReaction(c.env, e.ring_id, reaction, admin?.id ?? null, text);
    if (out.ok) c.executionCtx.waitUntil(notifyReaction(c.env, e.ring_id, reaction).then(() => afterActivity(c.env, out.ownerId)));
    return out.ok ? c.json({ ok: true }) : c.json({ error: out.error }, out.status);
  }

  return c.json({ error: "unknown_event" }, 400);
});
