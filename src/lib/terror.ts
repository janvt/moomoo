/**
 * The Reign of Terror Factor (RTF): 0..100, how much a friend has been
 * terrorising Jan lately. Pure function, so the formula is easy to tune.
 *
 * 1. Every event earns terror points. Jan's reaction is the main signal,
 *    rising with annoyance: ❤️ liked it < 🔥 slightly annoyed < 😂 surprised
 *    < 🍆 interrupted sexy time. Unreacted rings, tries while he slept and
 *    rings the site refused count too.
 * 2. Rings that rang are scaled by how loud they were: measured by the
 *    bell's microphone when known (×2 per +10 dB around 90 dB), otherwise
 *    guessed from the profile. Night rings (22:00-07:00 Zurich) count a bit more.
 *    Rings that played in Jan's wake-up medley are an ambush: ×1.5, plus 25%
 *    per extra ring in the same medley (combo, capped at ×2).
 * 3. Points decay with a 3-day half-life, so she can redeem herself.
 * 4. RTF = 100 × (1 − e^(−points / 15)), capped at 99: climbs fast, never hits 100.
 */

export const TERROR = {
  reaction: { heart: 0.5, fire: 2, joy: 3.5, eggplant: 8 } as Record<string, number>,
  unreacted: 1,
  asleep: 2.5, // HA denied it because Jan was asleep: points for audacity
  refused: 0.3, // the site said no (cooldown spam etc.): points for persistence
  intensity: { tinkle: 0.6, quiet: 0.8, loud: 1, obnoxious: 1.5 } as Record<string, number>,
  // Measured loudness (dB SPL at the bell) beats the profile guess:
  // ×1 at ref, doubling every doubleEvery dB, clamped to min..max.
  loudness: { ref: 90, doubleEvery: 10, min: 0.4, max: 2.5 },
  night: 1.25,
  medleyAmbush: 1.5, // first thing Jan hears when he wakes up
  medleyCombo: 0.25, // per extra ring in the same medley…
  medleyComboMax: 2, // …up to this multiplier
  halfLifeDays: 3,
  scale: 15,
};

export const TERROR_TITLES: [min: number, emoji: string, title: string][] = [
  [95, "🌋", "Udderly Unhinged"],
  [80, "🔥", "Bovine Reign of Terror"],
  [55, "👑", "Cowbell Moo-narch"],
  [30, "🤠", "Cattle-ist of Chaos"],
  [10, "🐮", "Udder Mischief-Maker"],
  [0, "🐄", "Moo-dest Grazer"],
];

export interface TerrorRing {
  pattern: string;
  status: string;
  reason: string | null;
  requested_at: number;
  reaction?: string | null;
  /** Set on rings that played (or were queued) in a wake-up medley. */
  medley_id?: string | null;
  /** dB SPL measured at the bell, when the microphone heard it. */
  loudness?: number | null;
}

export interface TerrorStats {
  score: number;
  emoji: string;
  title: string;
  /** Score as it stood 7 days ago, for the trend. */
  week_ago: number;
  /** Category with the most (decayed) points: a reaction id, "unreacted", "asleep", "medley" or "refused". */
  top: string | null;
  points: number;
}

const DAY_MS = 86_400_000;

/** How hard a ring hit: measured loudness if known, else the profile's guess. */
export function loudnessFactor(r: Pick<TerrorRing, "pattern" | "loudness">): number {
  if (typeof r.loudness === "number" && Number.isFinite(r.loudness)) {
    const { ref, doubleEvery, min, max } = TERROR.loudness;
    return Math.min(max, Math.max(min, 2 ** ((r.loudness - ref) / doubleEvery)));
  }
  return TERROR.intensity[r.pattern] ?? 1;
}
const hourFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", hour: "2-digit", hourCycle: "h23" });
const isNight = (t: number) => {
  const h = Number(hourFmt.format(t));
  return h >= 22 || h < 7;
};

function points(rings: TerrorRing[], refusedAt: number[], now: number) {
  const byCategory: Record<string, number> = {};
  const add = (category: string, p: number, at: number) => {
    if (at > now) return;
    const w = p * 0.5 ** ((now - at) / DAY_MS / TERROR.halfLifeDays);
    byCategory[category] = (byCategory[category] ?? 0) + w;
  };
  const medleySize: Record<string, number> = {};
  for (const r of rings) if (r.medley_id && r.status === "rung") medleySize[r.medley_id] = (medleySize[r.medley_id] ?? 0) + 1;

  for (const r of rings) {
    // Audacity points for trying while Jan slept, even if it later played at wake-up.
    if (r.reason === "asleep") add("asleep", TERROR.asleep, r.requested_at);
    if (r.status === "rung") {
      const base = r.reaction ? (TERROR.reaction[r.reaction] ?? TERROR.unreacted) : TERROR.unreacted;
      const p = base * loudnessFactor(r) * (isNight(r.requested_at) ? TERROR.night : 1);
      add(r.reaction ?? "unreacted", p, r.requested_at);
      // Wake-up ambush: the extra points go to their own category.
      const size = r.medley_id ? medleySize[r.medley_id] : 0;
      if (size) {
        const combo = Math.min(TERROR.medleyComboMax, 1 + TERROR.medleyCombo * (size - 1));
        add("medley", p * (TERROR.medleyAmbush * combo - 1), r.requested_at);
      }
    }
  }
  for (const at of refusedAt) add("refused", TERROR.refused, at);
  const total = Object.values(byCategory).reduce((a, b) => a + b, 0);
  const top = Object.entries(byCategory).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { total, top };
}

// Capped at 99: true terror is asymptotic.
const toScore = (p: number) => Math.min(99, Math.round(100 * (1 - Math.exp(-p / TERROR.scale))));

export function titleFor(score: number) {
  const [, emoji, title] = TERROR_TITLES.find(([min]) => score >= min)!;
  return { emoji, title };
}

/** RTF for a set of a friend's rings and site refusals (timestamps). */
export function reignOfTerror(rings: TerrorRing[], refusedAt: number[], now = Date.now()): TerrorStats {
  const current = points(rings, refusedAt, now);
  const score = toScore(current.total);
  return {
    score,
    ...titleFor(score),
    week_ago: toScore(points(rings, refusedAt, now - 7 * DAY_MS).total),
    top: current.total > 0 ? current.top : null,
    points: Math.round(current.total * 10) / 10,
  };
}
