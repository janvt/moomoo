import type { Env } from "../env";

export interface Settings {
  cooldown_seconds: number;
  hourly_limit: number;
  ring_timeout_seconds: number;
  /** Rings that can wait for Jan's wake-up medley (0 = feature off). */
  wake_queue_max: number;
}

export const SETTING_KEYS = ["cooldown_seconds", "hourly_limit", "ring_timeout_seconds", "wake_queue_max"] as const;

export async function getSettings(env: Env): Promise<Settings> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  return {
    cooldown_seconds: Number(m.cooldown_seconds ?? 10),
    hourly_limit: Number(m.hourly_limit ?? 12),
    ring_timeout_seconds: Number(m.ring_timeout_seconds ?? 45),
    wake_queue_max: Number(m.wake_queue_max ?? 10),
  };
}

export function audit(env: Env, actorId: string | null, action: string, detail: unknown): D1PreparedStatement {
  return env.DB.prepare("INSERT INTO audit_log (actor_id, action, detail, created_at) VALUES (?, ?, ?, ?)").bind(
    actorId,
    action,
    JSON.stringify(detail),
    Date.now(),
  );
}

export interface DeviceState {
  sleep: boolean | null;
  home: boolean | null;
  muted: boolean | null;
  /** Jan's free-text reason, only while muted. */
  mute_reason: string | null;
  online: boolean | null;
  last_ring: { at: string; pattern: string } | null;
  updated_at: number | null;
  stale: boolean;
}

/** HA heartbeats every 10 minutes; after 30 without news we stop trusting the state. */
export const STATE_STALE_MS = 30 * 60 * 1000;

export async function getDeviceState(env: Env): Promise<DeviceState> {
  const [r, last] = await Promise.all([
    env.DB.prepare("SELECT sleep, home, muted, mute_reason, online, updated_at FROM device_state WHERE id = 1").first<{
      sleep: number | null;
      home: number | null;
      muted: number | null;
      mute_reason: string | null;
      online: number | null;
      updated_at: number | null;
    }>(),
    // Rings HA confirmed. Rings started inside HA (e.g. "Play tuning") don't count.
    env.DB.prepare("SELECT pattern, resolved_at FROM rings WHERE status = 'rung' ORDER BY resolved_at DESC LIMIT 1").first<{
      pattern: string;
      resolved_at: number;
    }>(),
  ]);
  const stale = !r?.updated_at || Date.now() - r.updated_at > STATE_STALE_MS;
  return {
    sleep: r?.sleep == null ? null : r.sleep === 1,
    home: r?.home == null ? null : r.home === 1,
    muted: r?.muted == null ? null : r.muted === 1,
    mute_reason: r?.muted === 1 ? (r.mute_reason ?? null) : null,
    online: r?.online == null ? null : r.online === 1,
    last_ring: last ? { at: new Date(last.resolved_at).toISOString(), pattern: last.pattern } : null,
    updated_at: r?.updated_at ?? null,
    stale,
  };
}

export interface HaStatus {
  status: "ok" | "unknown" | "stale" | "webhook_failing";
  last_seen: number | null;
  detail: string;
}

/**
 * Health of the HA link, from what the backend already observes (it never
 * calls HA except to ring): pushes prove HA → backend works, the latest
 * resolved ring shows whether backend → HA works.
 */
export async function getHaStatus(env: Env, state: DeviceState): Promise<HaStatus> {
  const last_seen = state.updated_at;
  if (!last_seen) return { status: "unknown", last_seen, detail: "Never heard from Home Assistant." };
  if (state.stale) return { status: "stale", last_seen, detail: "Home Assistant has gone quiet." };
  const ring = await env.DB.prepare(
    "SELECT status FROM rings WHERE status != 'pending' ORDER BY COALESCE(resolved_at, requested_at) DESC LIMIT 1",
  ).first<{ status: string }>();
  if (ring?.status === "failed") return { status: "webhook_failing", last_seen, detail: "The last ring couldn't reach Home Assistant." };
  if (ring?.status === "lost") return { status: "webhook_failing", last_seen, detail: "Home Assistant never answered the last ring." };
  return { status: "ok", last_seen, detail: "Home Assistant is connected." };
}

/**
 * Housekeeping, cheap enough to run on reads and from cron:
 * - rings HA never answered for become "lost"
 * - expired sessions, challenges and nonces are deleted
 */
export async function sweep(env: Env): Promise<void> {
  const s = await getSettings(env);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE rings SET status = 'lost', message = 'No answer from the barn.', resolved_at = ? WHERE status = 'pending' AND requested_at < ?",
    ).bind(now, now - s.ring_timeout_seconds * 1000),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM ingest_nonces WHERE expires_at < ?").bind(now),
  ]);
}
