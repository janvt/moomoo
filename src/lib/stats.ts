import { PATTERNS, REACTIONS, type Env } from "../env";
import { getDeviceState } from "./db";
import { reignOfTerror, type TerrorStats } from "./terror";

const TZ = "Europe/Zurich";
const DAY_MS = 86_400_000;

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const hourFmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" });

/** Calendar day in Zurich as YYYY-MM-DD. */
const zurichDay = (t: number) => dayFmt.format(t);
const zurichHour = (t: number) => Number(hourFmt.format(t));
/** Whole days between two YYYY-MM-DD strings. */
const dayDiff = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);

interface RingFact {
  pattern: string;
  status: string;
  reason: string | null;
  requested_at: number;
  resolved_at: number | null;
  reaction?: string | null;
  reacted_at?: number | null;
  medley_id?: string | null;
  loudness?: number | null;
  role?: string;
}

export interface RingStats {
  total_rung: number;
  by_pattern: Record<string, number>;
  favourite: string | null;
  /** Loudest and quietest rings the bell's microphone measured (dB SPL), if any. */
  loudest: { loudness: number; pattern: string; at: number } | null;
  quietest: { loudness: number; pattern: string; at: number } | null;
  this_week: number;
  last_week: number;
  longest_streak_days: number;
  current_streak_days: number;
  busiest_hour: number | null;
  busiest_hour_count: number;
  tried_while_asleep: number;
  denied_total: number;
  refused: Record<string, number>;
  refused_total: number;
  first_ring_at: number | null;
  reactions: ReactionStats;
  terror: TerrorStats;
}

export interface ReactionStats {
  total: number;
  by_reaction: Record<string, number>;
  favourite: string | null;
  /** Friends' rings that rang: only those can get a reaction. */
  reactable: number;
  median_reaction_ms: number | null;
}

/** Fun stats over rings. `userId` scopes them to one friend; null means everyone. */
export async function ringStats(env: Env, userId: string | null, now = Date.now()): Promise<RingStats> {
  const [{ results: rings }, { results: refusals }] = await Promise.all([
    env.DB.prepare(
      `SELECT r.pattern, r.status, r.reason, r.requested_at, r.resolved_at, r.reaction, r.reacted_at, r.medley_id, r.loudness, u.role
       FROM rings r JOIN users u ON u.id = r.user_id WHERE ?1 IS NULL OR r.user_id = ?1`,
    )
      .bind(userId)
      .all<RingFact>(),
    env.DB.prepare(
      `SELECT json_extract(a.detail, '$.reason') AS reason, a.created_at, u.role FROM audit_log a
       LEFT JOIN users u ON u.id = a.actor_id
       WHERE a.action = 'ring.refused' AND (?1 IS NULL OR a.actor_id = ?1)`,
    )
      .bind(userId)
      .all<{ reason: string; created_at: number; role: string | null }>(),
  ]);

  const rung = rings.filter((r) => r.status === "rung");
  const by_pattern: Record<string, number> = Object.fromEntries(Object.keys(PATTERNS).map((p) => [p, 0]));
  for (const r of rung) by_pattern[r.pattern] = (by_pattern[r.pattern] ?? 0) + 1;
  const top = Object.entries(by_pattern).sort((a, b) => b[1] - a[1])[0];

  const hours = new Array<number>(24).fill(0);
  for (const r of rung) hours[zurichHour(r.requested_at)]++;
  const busiestCount = Math.max(...hours);

  // Streaks: consecutive Zurich calendar days with at least one ring that rang.
  const days = [...new Set(rung.map((r) => zurichDay(r.requested_at)))].sort();
  let longest = 0;
  let run = 0;
  for (let i = 0; i < days.length; i++) {
    run = i > 0 && dayDiff(days[i - 1], days[i]) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
  }
  // The current streak survives until a full day passes without a ring.
  const today = zurichDay(now);
  const current = days.length && dayDiff(days[days.length - 1], today) <= 1 ? run : 0;

  const refused: Record<string, number> = {};
  for (const r of refusals) refused[r.reason] = (refused[r.reason] ?? 0) + 1;
  return {
    total_rung: rung.length,
    by_pattern,
    favourite: top && top[1] > 0 ? top[0] : null,
    loudest: extremeRing(rung, (a, b) => a > b),
    quietest: extremeRing(rung, (a, b) => a < b),
    this_week: rung.filter((r) => r.requested_at > now - 7 * DAY_MS).length,
    last_week: rung.filter((r) => r.requested_at <= now - 7 * DAY_MS && r.requested_at > now - 14 * DAY_MS).length,
    longest_streak_days: longest,
    current_streak_days: current,
    busiest_hour: busiestCount > 0 ? hours.indexOf(busiestCount) : null,
    busiest_hour_count: busiestCount,
    // Includes rings that later played in the wake-up medley (status rung, reason kept).
    tried_while_asleep: rings.filter((r) => r.reason === "asleep").length,
    denied_total: rings.filter((r) => r.status === "denied").length,
    refused,
    refused_total: refusals.length,
    first_ring_at: rings.length ? Math.min(...rings.map((r) => r.requested_at)) : null,
    reactions: reactionStats(rings),
    // Only friends can terrorise Jan; his own rings and refusals don't count.
    terror: reignOfTerror(
      rings.filter((r) => r.role === "friend"),
      refusals.filter((r) => r.role === "friend").map((r) => r.created_at),
      now,
    ),
  };
}

/** The measured ring that wins `better` (louder or quieter), if any. */
function extremeRing(rings: RingFact[], better: (a: number, b: number) => boolean): RingStats["loudest"] {
  let best: RingStats["loudest"] = null;
  for (const r of rings) {
    if (typeof r.loudness === "number" && (!best || better(r.loudness, best.loudness))) {
      best = { loudness: Math.round(r.loudness * 10) / 10, pattern: r.pattern, at: r.requested_at };
    }
  }
  return best;
}

/** Jan's reactions to friends' rings that rang. */
function reactionStats(rings: RingFact[]): ReactionStats {
  const reactable = rings.filter((r) => r.status === "rung" && r.role === "friend");
  const reacted = reactable.filter((r) => r.reaction);
  const by_reaction: Record<string, number> = Object.fromEntries(Object.keys(REACTIONS).map((k) => [k, 0]));
  for (const r of reacted) by_reaction[r.reaction!] = (by_reaction[r.reaction!] ?? 0) + 1;
  const top = Object.entries(by_reaction).sort((a, b) => b[1] - a[1])[0];
  // Time from the ring going through to Jan's (latest) reaction.
  const times = reacted
    .filter((r) => r.reacted_at && r.resolved_at)
    .map((r) => Math.max(0, r.reacted_at! - r.resolved_at!))
    .sort((a, b) => a - b);
  return {
    total: reacted.length,
    by_reaction,
    favourite: top && top[1] > 0 ? top[0] : null,
    reactable: reactable.length,
    median_reaction_ms: times.length ? times[Math.floor((times.length - 1) / 2)] : null,
  };
}

export interface ReliabilityStats {
  outcomes_30d: Record<string, number>;
  outcomes_all: Record<string, number>;
  median_response_ms: number | null;
  p90_response_ms: number | null;
  last_outage: { from: number; to: number; duration_ms: number } | null;
  current_outage_since: number | null;
}

const OUTCOMES = ["rung", "denied", "failed", "lost"] as const;

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** How well the site ↔ HA link works. Admin only. */
export async function reliabilityStats(env: Env, now = Date.now()): Promise<ReliabilityStats> {
  const [{ results: rings }, outage, state] = await Promise.all([
    env.DB.prepare("SELECT status, requested_at, resolved_at FROM rings WHERE status != 'pending'").all<RingFact>(),
    env.DB.prepare("SELECT detail, created_at FROM audit_log WHERE action = 'ha.back' ORDER BY id DESC LIMIT 1").first<{
      detail: string;
      created_at: number;
    }>(),
    getDeviceState(env),
  ]);

  const count = (list: RingFact[]) => Object.fromEntries(OUTCOMES.map((o) => [o, list.filter((r) => r.status === o).length]));
  // Response time = webhook sent until HA's verdict arrived. Only HA-answered rings count.
  const times = rings
    .filter((r) => (r.status === "rung" || r.status === "denied") && r.resolved_at)
    .map((r) => r.resolved_at! - r.requested_at)
    .sort((a, b) => a - b);

  let last_outage: ReliabilityStats["last_outage"] = null;
  if (outage) {
    const d = JSON.parse(outage.detail) as { quiet_since: number; gap_ms: number };
    last_outage = { from: d.quiet_since, to: outage.created_at, duration_ms: d.gap_ms };
  }

  return {
    outcomes_30d: count(rings.filter((r) => r.requested_at > now - 30 * DAY_MS)),
    outcomes_all: count(rings),
    median_response_ms: percentile(times, 0.5),
    p90_response_ms: percentile(times, 0.9),
    last_outage,
    current_outage_since: state.updated_at && state.stale ? state.updated_at : null,
  };
}
