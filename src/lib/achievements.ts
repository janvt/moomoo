/**
 * The Viehschau: achievements ("rosettes") for friends, from "ring once" to "your daily
 * ring counts were the Fibonacci sequence". Each one is a pure predicate over
 * her history (see AchievementContext), so they're easy to add and to test.
 * Times are Europe/Zurich, where the bell hangs.
 */

import { terrorSteps, toScore, zeroSpells, type ZeroSpell } from "./terror";

export type Tier = "bronze" | "silver" | "gold" | "legendary";

export interface AchRing {
  pattern: string;
  status: string;
  reason: string | null;
  requested_at: number;
  resolved_at: number | null;
  reaction: string | null;
  reacted_at: number | null;
  note: string | null;
  medley_id: string | null;
  loudness?: number | null;
  /** Her taps as JSON [{t, d}] for tap rhythms (pattern "rhythm"). */
  rhythm?: string | null;
}

export interface AchievementContext {
  now: number;
  /** All her rings, any status, oldest first. */
  rings: AchRing[];
  /** Timestamps of rings the site refused (cooldown, hourly limit, …). */
  refusals: number[];
  /** Current Reign of Terror factor. */
  terrorScore: number;
  /** Title levels she was promoted/demoted to, oldest first (from the audit log). */
  terrorEvents: { kind: "promoted" | "demoted"; to: number; at: number }[];
  /** Highest title level she's at or has reached (0..5). */
  terrorLevel: number;
  pushDevices: number;
  /** Loudest ring Jan has rung himself (dB SPL), for "Louder Than Jan". */
  janLoudest?: number | null;
}

export interface Achievement {
  id: string;
  emoji: string;
  name: string;
  description: string;
  tier: Tier;
  /** Hidden as "???" until unlocked. */
  secret?: boolean;
  check: (c: AchievementContext) => boolean;
  /** For countable ones: [current, goal]. */
  progress?: (c: AchievementContext) => [number, number];
}

// ---------- helpers ----------

const zFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Zurich",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  weekday: "short",
  hourCycle: "h23",
});
/** Zurich wall-clock parts of a timestamp. */
export function zurich(t: number) {
  const p = Object.fromEntries(zFmt.formatToParts(t).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, wd: p.weekday, day: `${p.year}-${p.month}-${p.day}` };
}
const DAY = 86_400_000;
const dayNumber = (day: string) => Math.round(Date.parse(day) / DAY);

const rung = (c: AchievementContext) => c.rings.filter((r) => r.status === "rung");
const reacted = (c: AchievementContext) => rung(c).filter((r) => r.reaction && r.reacted_at);
const countRung = (c: AchievementContext) => rung(c).length;
const atLeast = (n: number, f: (c: AchievementContext) => number) => ({
  check: (c: AchievementContext) => f(c) >= n,
  progress: (c: AchievementContext): [number, number] => [Math.min(f(c), n), n],
});
const someRung = (pred: (z: ReturnType<typeof zurich>, r: AchRing) => boolean) => (c: AchievementContext) =>
  rung(c).some((r) => pred(zurich(r.requested_at), r));

/** Longest run of consecutive Zurich days with a ring that rang. */
function longestStreak(c: AchievementContext) {
  const days = [...new Set(rung(c).map((r) => dayNumber(zurich(r.requested_at).day)))].sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  days.forEach((d, i) => {
    run = i && d - days[i - 1] === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  });
  return best;
}

/** Rung rings per Zurich day number. */
function perDay(c: AchievementContext) {
  const m = new Map<number, number>();
  for (const r of rung(c)) {
    const d = dayNumber(zurich(r.requested_at).day);
    m.set(d, (m.get(d) ?? 0) + 1);
  }
  return m;
}

/** True if some window of `n` timestamps (sorted) fits in `ms`. */
function burst(times: number[], n: number, ms: number) {
  const t = [...times].sort((a, b) => a - b);
  for (let i = 0; i + n - 1 < t.length; i++) if (t[i + n - 1] - t[i] <= ms) return true;
  return false;
}

/** True if `seq` occurs as consecutive rung patterns, each within `gapMs` of the previous. */
function sequence(c: AchievementContext, seq: string[], gapMs: number) {
  const r = rung(c);
  for (let i = 0; i + seq.length <= r.length; i++) {
    let ok = true;
    for (let k = 0; k < seq.length && ok; k++) {
      ok = r[i + k].pattern === seq[k] && (k === 0 || r[i + k].requested_at - r[i + k - 1].requested_at <= gapMs);
    }
    if (ok) return true;
  }
  return false;
}

const reactionsCount = (c: AchievementContext, reaction: string) => reacted(c).filter((r) => r.reaction === reaction).length;
const medleySizes = (c: AchievementContext) => {
  const m = new Map<string, number>();
  for (const r of rung(c)) if (r.medley_id) m.set(r.medley_id, (m.get(r.medley_id) ?? 0) + 1);
  return [...m.values()];
};
const reasonCount = (c: AchievementContext, reason: string) => c.rings.filter((r) => r.reason === reason).length;
const notes = (c: AchievementContext) => c.rings.filter((r) => r.note);
const reachedLevels = (c: AchievementContext) => new Set([c.terrorLevel, ...c.terrorEvents.map((e) => e.to)]);
/**
 * Loudness thresholds in dB SPL, as measured by the bell's microphone (loudest
 * 1 s average of a ring). Baseline of 14 Oct 2026: tinkle ~76, quiet ~85,
 * loud 61–100 (erratic), obnoxious ~95. Digital full scale sits near 110 dB,
 * so "overload" is just under that.
 */
export const LOUD = { mime: 55, library: 80, tractor: 95, prideAvg: 93, thunder: 100, overload: 107, knobSpread: 25 };
/** Her rings the microphone measured, oldest first. */
const measured = (c: AchievementContext) => rung(c).filter((r): r is AchRing & { loudness: number } => typeof r.loudness === "number");
const loudest = (c: AchievementContext) => Math.max(-Infinity, ...measured(c).map((r) => r.loudness));
const isNightRing = (r: AchRing) => {
  const h = zurich(r.requested_at).h;
  return h >= 22 || h < 7;
};
/** Longest run of consecutive measured rings where `ok(prev, cur)` holds (prev is undefined for the first). */
function longestRun(c: AchievementContext, ok: (prev: number | undefined, cur: number) => boolean) {
  let best = 0;
  let run = 0;
  let prev: number | undefined;
  for (const { loudness } of measured(c)) {
    run = ok(run ? prev : undefined, loudness) ? run + 1 : ok(undefined, loudness) ? 1 : 0;
    best = Math.max(best, run);
    prev = loudness;
  }
  return best;
}
// Tap rhythms: each ring's taps (ms since the first tap, ms held).
type Taps = { t: number; d: number }[];
/** Presses at least this long count as long (a dash, a clap). */
const LONG_PRESS_MS = 250;
/** Her tap rhythms that rang, with their taps, oldest first. */
function rhythms(c: AchievementContext) {
  const out: { ring: AchRing; taps: Taps }[] = [];
  for (const ring of rung(c)) {
    if (ring.pattern !== "rhythm" || !ring.rhythm) continue;
    try {
      const taps = JSON.parse(ring.rhythm);
      if (Array.isArray(taps) && taps.length >= 2) out.push({ ring, taps });
    } catch {}
  }
  return out;
}
const someRhythm = (pred: (taps: Taps, ring: AchRing) => boolean) => (c: AchievementContext) => rhythms(c).some((x) => pred(x.taps, x.ring));
/** Time from each tap to the next. */
const intervals = (taps: Taps) => taps.slice(1).map((x, i) => x.t - taps[i].t);
const isLong = (d: number) => d >= LONG_PRESS_MS;
/** Every interval within `tol` (fraction) of their mean. */
function steady(taps: Taps, tol: number) {
  const iv = intervals(taps);
  const mean = iv.reduce((a, b) => a + b, 0) / iv.length;
  return mean > 0 && iv.every((x) => Math.abs(x - mean) <= tol * mean);
}
/** Do the intervals have this shape (relative lengths), at any tempo, within `tol`? */
function shaped(taps: Taps, shape: number[], tol = 0.3) {
  const iv = intervals(taps);
  if (iv.length !== shape.length) return false;
  const unit = iv.reduce((a, b) => a + b, 0) / shape.reduce((a, b) => a + b, 0);
  return unit > 0 && iv.every((x, i) => Math.abs(x - shape[i] * unit) <= tol * shape[i] * unit);
}
/** Same number of taps and every interval within 10% (or 20 ms). */
const sameRhythm = (a: Taps, b: Taps) => {
  if (a.length !== b.length || a.length < 3) return false;
  const ia = intervals(a);
  const ib = intervals(b);
  return ia.every((x, i) => Math.abs(x - ib[i]) <= Math.max(20, 0.1 * Math.max(x, ib[i])));
};
/** Lub-dub: 3 or more pairs, a short gap inside each pair and a long one between pairs. */
function heartbeat(taps: Taps) {
  const iv = intervals(taps);
  for (let i = 0; i + 5 <= iv.length; i++) {
    const w = iv.slice(i, i + 5); // s l s l s
    const short = [w[0], w[2], w[4]];
    const long = [w[1], w[3]];
    if (Math.max(...short) < 0.6 * Math.min(...long) && Math.max(...short) <= 1.4 * Math.min(...short) && Math.max(...long) <= 1.4 * Math.min(...long)) return true;
  }
  return false;
}
/** Morse: the presses (dot/dash) and longer gaps between letters, from release to the next press. */
function morse(taps: Taps, letters: string[]) {
  const code = letters.join("");
  if (taps.length !== code.length) return false;
  if (![...code].every((ch, i) => (ch === "-") === isLong(taps[i].d))) return false;
  if (letters.length < 2) return true;
  const gaps = taps.slice(1).map((x, i) => x.t - (taps[i].t + taps[i].d));
  const ends = new Set<number>();
  let k = -1;
  for (const l of letters.slice(0, -1)) ends.add((k += l.length));
  const between = gaps.filter((_, i) => ends.has(i));
  const within = gaps.filter((_, i) => !ends.has(i));
  return within.length === 0 || Math.min(...between) > 1.5 * Math.max(...within);
}
/** Stomp, stomp, CLAP, (rest): at least three times. */
function weWillRockYou(taps: Taps) {
  if (taps.length < 9) return false;
  const nine = taps.slice(0, 9);
  if (!nine.every((x, i) => isLong(x.d) === (i % 3 === 2))) return false;
  return shaped(nine, [1, 1, 2, 1, 1, 2, 1, 1]);
}

const EMOJI_ONLY = /^(?:[\p{Extended_Pictographic}\p{Emoji_Component}‍️]|\s)+$/u;
const PICTO = /\p{Extended_Pictographic}/gu;

// ---------- the list ----------

// ---------- redemption: decaying back to 0 ----------

const memo = <T>(f: (c: AchievementContext) => T) => {
  const cache = new WeakMap<AchievementContext, T>();
  return (c: AchievementContext) => {
    if (!cache.has(c)) cache.set(c, f(c));
    return cache.get(c)!;
  };
};
/** Every time her factor faded to 0, oldest first. */
const spells = memo((c): ZeroSpell[] => zeroSpells(c.rings, c.refusals, c.now));
const steps = memo((c) => terrorSteps(c.rings, c.refusals, c.now));
const zeroHits = (c: AchievementContext) => spells(c).length;
/** Longest stretch at 0 in whole days; the one she's in now counts as it grows. */
const longestZeroDays = (c: AchievementContext) => Math.max(0, ...spells(c).map((s) => Math.floor(((s.to ?? c.now) - s.from) / DAY)));
/** At 0 at 08:00 on 25 December (always CET), any year. */
const zeroOnChristmasMorning = (c: AchievementContext) =>
  spells(c).some((s) => {
    const end = s.to ?? c.now;
    for (let y = zurich(s.from).y; y <= zurich(end).y; y++) {
      const t = Date.parse(`${y}-12-25T08:00:00+01:00`);
      if (t >= s.from && t < end) return true;
    }
    return false;
  });
/** Back up to `score` within `ms` of leaving 0. */
const rebound = (c: AchievementContext, score: number, ms: number) =>
  spells(c).some((s) => s.to !== null && steps(c).some((st) => st.at >= s.to! && st.at - s.to! <= ms && toScore(st.points) >= score));

export const ACHIEVEMENTS: Achievement[] = [
  // Bronze: just showing up.
  { id: "first_moo", emoji: "🐄", name: "First Moo", description: "Ring the bell for the first time.", tier: "bronze", ...atLeast(1, countRung) },
  { id: "tinkle_toes", emoji: "🎐", name: "Tinkle Toes", description: "Ring a tinkle.", tier: "bronze", check: (c) => rung(c).some((r) => r.pattern === "tinkle") },
  {
    id: "full_spectrum",
    emoji: "🌈",
    name: "Full Spectrum",
    description: "Ring every profile at least once.",
    tier: "bronze",
    ...atLeast(4, (c) => new Set(rung(c).map((r) => r.pattern)).size),
  },
  { id: "pen_pal", emoji: "✉️", name: "Pen Pal", description: "Send a ring with a note.", tier: "bronze", check: (c) => notes(c).length > 0 },
  { id: "heartthrob", emoji: "❤️", name: "Heartthrob", description: "Get a ❤️ from Jan.", tier: "bronze", check: (c) => reactionsCount(c, "heart") > 0 },
  { id: "playing_with_fire", emoji: "🔥", name: "Playing with Fire", description: "Get a 🔥 from Jan.", tier: "bronze", check: (c) => reactionsCount(c, "fire") > 0 },
  { id: "comedian", emoji: "😂", name: "Comedian", description: "Get a 😂 from Jan.", tier: "bronze", check: (c) => reactionsCount(c, "joy") > 0 },
  { id: "oops", emoji: "🍆", name: "Oops.", description: "Get a 🍆 from Jan. You know what you did.", tier: "bronze", secret: true, check: (c) => reactionsCount(c, "eggplant") > 0 },
  { id: "bell_ringer", emoji: "🔔", name: "Bell Ringer", description: "Ring 10 times.", tier: "bronze", ...atLeast(10, countRung) },
  { id: "always_on", emoji: "📲", name: "Always On", description: "Turn on notifications.", tier: "bronze", check: (c) => c.pushDevices > 0 },

  // Loud: bronze.
  { id: "mic_check", emoji: "📢", name: "Mic Check, One Two", description: "Get a ring measured by the bell's microphone.", tier: "bronze", check: (c) => measured(c).length > 0 },
  {
    id: "library_voice",
    emoji: "🤫",
    name: "Library Voice",
    description: `Ring under ${LOUD.library} dB. Technically, you rang.`,
    tier: "bronze",
    check: (c) => measured(c).some((r) => r.loudness < LOUD.library),
  },
  {
    id: "big_tinkle_energy",
    emoji: "🎐",
    name: "Big Tinkle Energy",
    description: "Ring a tinkle louder than one of your obnoxious rings.",
    tier: "bronze",
    check: (c) => {
      const m = measured(c);
      const quietestObnoxious = Math.min(Infinity, ...m.filter((r) => r.pattern === "obnoxious").map((r) => r.loudness));
      return m.some((r) => r.pattern === "tinkle" && r.loudness > quietestObnoxious);
    },
  },

  // Rhythm: bronze.
  { id: "first_beat", emoji: "🥁", name: "First Beat", description: "Send a tap rhythm.", tier: "bronze", check: (c) => rhythms(c).length > 0 },
  { id: "composer", emoji: "🎵", name: "Composer", description: "Get a ❤️ from Jan on one of your rhythms.", tier: "bronze", check: someRhythm((_t, r) => r.reaction === "heart") },

  // Silver: getting into it.
  { id: "night_owl", emoji: "🦉", name: "Night Owl", description: "Ring between 2 and 4 a.m.", tier: "silver", check: someRung((z) => z.h === 2 || z.h === 3) },
  { id: "early_bird", emoji: "🐓", name: "Early Bird", description: "Ring between 5 and 6 a.m.", tier: "silver", check: someRung((z) => z.h === 5) },
  { id: "sleep_disturber", emoji: "😴", name: "Sleep Disturber", description: "Try 5 times while Jan sleeps.", tier: "silver", ...atLeast(5, (c) => reasonCount(c, "asleep")) },
  { id: "alarm_clock", emoji: "⏰", name: "Human Alarm Clock", description: "Have a ring played in Jan's wake-up medley.", tier: "silver", check: (c) => medleySizes(c).length > 0 },
  {
    id: "welcome_home",
    emoji: "🏠",
    name: "Welcome Home Committee",
    description: "Have a ring waiting for Jan when he gets home.",
    tier: "silver",
    check: (c) => rung(c).some((r) => r.reason === "away" && r.medley_id),
  },
  { id: "creature_of_habit", emoji: "📅", name: "Creature of Habit", description: "Ring 7 days in a row.", tier: "silver", ...atLeast(7, longestStreak) },
  { id: "barn_door", emoji: "🚧", name: "Barn Door Enthusiast", description: "Get turned away by the barn door 10 times.", tier: "silver", ...atLeast(10, (c) => c.refusals.length) },
  {
    id: "weekend_warrior",
    emoji: "🎉",
    name: "Weekend Warrior",
    description: "Ring on a Saturday and the Sunday after.",
    tier: "silver",
    check: (c) => {
      const days = new Set(rung(c).map((r) => dayNumber(zurich(r.requested_at).day)));
      return rung(c).some((r) => zurich(r.requested_at).wd === "Sat" && days.has(dayNumber(zurich(r.requested_at).day) + 1));
    },
  },
  {
    id: "full_house",
    emoji: "🃏",
    name: "Full House",
    description: "Collect all four reactions.",
    tier: "silver",
    ...atLeast(4, (c) => new Set(reacted(c).map((r) => r.reaction)).size),
  },
  {
    id: "quick_draw",
    emoji: "⚡",
    name: "Quick Draw",
    description: "Get a reaction within a minute of ringing.",
    tier: "silver",
    check: (c) => reacted(c).some((r) => r.reacted_at! - (r.resolved_at ?? r.requested_at) <= 60_000),
  },
  { id: "the_answer", emoji: "🌌", name: "The Answer", description: "Ring 42 times.", tier: "silver", ...atLeast(42, countRung) },
  { id: "poet", emoji: "📜", name: "Poet", description: "Send 10 notes.", tier: "silver", ...atLeast(10, (c) => notes(c).length) },
  { id: "triple_tap", emoji: "🎯", name: "Triple Tap", description: "Get 3 rings through within 45 seconds.", tier: "silver", check: (c) => burst(rung(c).map((r) => r.requested_at), 3, 45_000) },
  { id: "leet", emoji: "⌨️", name: "1337", description: "Ring at 13:37.", tier: "silver", secret: true, check: someRung((z) => z.h === 13 && z.min === 37) },
  { id: "pi_moo", emoji: "🥧", name: "π Moo", description: "Ring at 3:14.", tier: "silver", secret: true, check: someRung((z) => (z.h === 3 || z.h === 15) && z.min === 14) },
  { id: "talking_to_a_wall", emoji: "🧱", name: "Talking to a Wall", description: "Try 3 times while MooMoo is muted.", tier: "silver", secret: true, ...atLeast(3, (c) => reasonCount(c, "muted")) },

  // Redemption: silver.
  { id: "grazing_in_peace", emoji: "🕊️", name: "Grazing in Peace", description: "Let your Reign of Terror factor decay all the way to 0.", tier: "silver", check: (c) => zeroHits(c) >= 1 },
  { id: "zen_cow", emoji: "🧘", name: "Zen and the Art of Cow Maintenance", description: "Stay at 0 for 7 days straight.", tier: "silver", ...atLeast(7, longestZeroDays) },
  {
    id: "couldnt_help_yourself",
    emoji: "🫠",
    name: "Couldn't Help Yourself",
    description: "Earn terror points again within an hour of reaching 0.",
    tier: "silver",
    secret: true,
    check: (c) => spells(c).some((s) => s.to !== null && s.to - s.from <= 3_600_000),
  },
  // Loud: silver.
  { id: "tractor_pull", emoji: "🚜", name: "Tractor Pull", description: `Ring over ${LOUD.tractor} dB. Louder than a passing tractor.`, tier: "silver", check: (c) => loudest(c) >= LOUD.tractor },
  {
    id: "rising_tide",
    emoji: "📈",
    name: "Rising Tide",
    description: "Three rings in a row, each louder than the last.",
    tier: "silver",
    ...atLeast(3, (c) => longestRun(c, (prev, cur) => prev === undefined || cur > prev)),
  },
  {
    id: "volume_knob",
    emoji: "🎚️",
    name: "Volume Knob Enthusiast",
    description: `Ring ${LOUD.knobSpread} dB apart on the same day: whisper, then scream.`,
    tier: "silver",
    check: (c) => {
      const byDay = new Map<string, number[]>();
      for (const r of measured(c)) {
        const d = zurich(r.requested_at).day;
        byDay.set(d, [...(byDay.get(d) ?? []), r.loudness]);
      }
      return [...byDay.values()].some((l) => Math.max(...l) - Math.min(...l) >= LOUD.knobSpread);
    },
  },
  {
    id: "turn_it_up",
    emoji: "🔊",
    name: "Turn It Up to Eleven",
    description: "Beat your own loudest ring.",
    tier: "silver",
    check: (c) => measured(c).some((r, i, m) => i > 0 && r.loudness > Math.max(...m.slice(0, i).map((x) => x.loudness))),
  },
  { id: "moo_point", emoji: "🐮", name: "Moo Point", description: "Ring at exactly 69 dB. Nice.", tier: "silver", secret: true, check: (c) => measured(c).some((r) => Math.round(r.loudness) === 69) },

  // Rhythm: silver.
  { id: "drum_solo", emoji: "🪘", name: "Drum Solo", description: "Use all 40 taps in one rhythm.", tier: "silver", check: someRhythm((t) => t.length >= 40) },
  { id: "largo", emoji: "🐢", name: "Largo", description: "Spread six taps or fewer over at least 12 seconds.", tier: "silver", check: someRhythm((t) => t.length <= 6 && t.at(-1)!.t >= 12_000) },
  {
    id: "blast_beat",
    emoji: "⚡",
    name: "Blast Beat",
    description: "Tap faster than the bell can swing for most of a rhythm. The cow tries its best.",
    tier: "silver",
    check: someRhythm((t) => t.length >= 8 && intervals(t).filter((x) => x < 180).length >= 0.75 * (t.length - 1)),
  },
  {
    id: "groundhog_day",
    emoji: "🔁",
    name: "Groundhog Day",
    description: "Send the same rhythm twice.",
    tier: "silver",
    check: (c) => {
      const all = rhythms(c);
      return all.some((a, i) => all.slice(i + 1).some((b) => sameRhythm(a.taps, b.taps)));
    },
  },

  // Gold: commitment.
  { id: "centurion", emoji: "💯", name: "Centurion", description: "Ring 100 times.", tier: "gold", ...atLeast(100, countRung) },
  { id: "moo_narch", emoji: "👑", name: "Long Live the Moo-narch", description: "Become a Cowbell Moo-narch.", tier: "gold", check: (c) => Math.max(...reachedLevels(c)) >= 3 },
  {
    id: "eggplant_express",
    emoji: "🚄",
    name: "Eggplant Express",
    description: "Get three 🍆 within a week.",
    tier: "gold",
    secret: true,
    check: (c) => burst(reacted(c).filter((r) => r.reaction === "eggplant").map((r) => r.reacted_at!), 3, 7 * DAY),
  },
  {
    id: "jackpot",
    emoji: "🎰",
    name: "Jackpot",
    description: "Collect all four reactions within one week.",
    tier: "gold",
    check: (c) => {
      const r = reacted(c).sort((a, b) => a.reacted_at! - b.reacted_at!);
      return r.some((x) => new Set(r.filter((y) => y.reacted_at! >= x.reacted_at! && y.reacted_at! - x.reacted_at! <= 7 * DAY).map((y) => y.reaction)).size === 4);
    },
  },
  { id: "medley_maestro", emoji: "🎼", name: "Medley Maestro", description: "Have 5 of your rings in one wake-up medley.", tier: "gold", ...atLeast(5, (c) => Math.max(0, ...medleySizes(c))) },
  { id: "ruminant_routine", emoji: "🗓️", name: "Ruminant Routine", description: "Ring 30 days in a row.", tier: "gold", ...atLeast(30, longestStreak) },
  {
    id: "patience_of_a_cow",
    emoji: "🧘",
    name: "Patience of a Cow",
    description: "Don't ring for a whole week, then come back.",
    tier: "gold",
    check: (c) => c.rings.some((r, i) => i > 0 && r.status === "rung" && r.requested_at - c.rings[i - 1].requested_at >= 7 * DAY),
  },
  {
    id: "left_on_read",
    emoji: "👻",
    name: "Left on Read",
    description: "Ring 10 times in a row without Jan reacting.",
    tier: "gold",
    ...atLeast(10, (c) => {
      let best = 0;
      let run = 0;
      for (const r of rung(c)) best = Math.max(best, (run = r.reaction ? 0 : run + 1));
      return best;
    }),
  },
  {
    id: "comeback_kid",
    emoji: "🔄",
    name: "Comeback Kid",
    description: "Win back a title you were demoted from.",
    tier: "gold",
    check: (c) => c.terrorEvents.some((d, i) => d.kind === "demoted" && c.terrorEvents.slice(i + 1).some((p) => p.kind === "promoted" && p.to > d.to)),
  },
  { id: "cinderella", emoji: "🕛", name: "Cinderella", description: "Ring at the stroke of midnight.", tier: "gold", secret: true, check: someRung((z) => z.h === 0 && z.min === 0) },
  { id: "unlucky_moo", emoji: "🐈‍⬛", name: "Unlucky Moo", description: "Ring on a Friday the 13th.", tier: "gold", secret: true, check: someRung((z) => z.wd === "Fri" && z.d === 13) },
  { id: "swiss_birthday", emoji: "🇨🇭", name: "Happy Birthday, Switzerland", description: "Ring on 1 August.", tier: "gold", secret: true, check: someRung((z) => z.m === 8 && z.d === 1) },
  { id: "jingle_bell_rock", emoji: "🎄", name: "Jingle Bell Rock", description: "Ring over Christmas (24–26 December).", tier: "gold", secret: true, check: someRung((z) => z.m === 12 && z.d >= 24 && z.d <= 26) },
  { id: "moo_year", emoji: "🎆", name: "Happy Moo Year", description: "Ring in the first hour of the year.", tier: "gold", secret: true, check: someRung((z) => z.m === 1 && z.d === 1 && z.h === 0) },
  { id: "stuck_in_the_mud", emoji: "🪨", name: "Stuck in the Mud", description: "Ring while the bell was too stuck to move.", tier: "gold", secret: true, check: (c) => reasonCount(c, "no_motion") > 0 },

  // Redemption: gold.
  { id: "repeat_repenter", emoji: "🙏", name: "Repeat Repenter", description: "Decay back to 0 three times.", tier: "gold", ...atLeast(3, zeroHits) },
  { id: "holy_cow", emoji: "😇", name: "Holy Cow", description: "Stay at 0 for 30 days straight.", tier: "gold", ...atLeast(30, longestZeroDays) },
  { id: "redemption_arc", emoji: "🎭", name: "Redemption Arc", description: "Fade all the way to 0 after a 🔥 Bovine Reign of Terror.", tier: "gold", check: (c) => spells(c).some((s) => s.peak >= 80) },
  { id: "nice_list", emoji: "🎅", name: "Nice List", description: "Be at 0 on Christmas morning, when Santa checks his list.", tier: "gold", secret: true, check: zeroOnChristmasMorning },
  // Loud: gold.
  { id: "thunder_cow", emoji: "🌩️", name: "Thunder Cow", description: `Ring over ${LOUD.thunder} dB.`, tier: "gold", check: (c) => loudest(c) >= LOUD.thunder },
  {
    id: "alpine_echo",
    emoji: "🏔️",
    name: "Alpine Echo",
    description: `Five rings in a row over ${LOUD.tractor} dB. They heard it in the next valley.`,
    tier: "gold",
    ...atLeast(5, (c) => longestRun(c, (_prev, cur) => cur >= LOUD.tractor)),
  },
  {
    id: "loud_and_proud",
    emoji: "🫨",
    name: "Loud and Proud",
    description: `Average ${LOUD.prideAvg} dB or more over your last 20 rings.`,
    tier: "gold",
    check: (c) => {
      const last = measured(c).slice(-20);
      return last.length === 20 && last.reduce((a, r) => a + r.loudness, 0) / 20 >= LOUD.prideAvg;
    },
  },
  {
    id: "louder_than_jan",
    emoji: "🥇",
    name: "Louder Than Jan",
    description: "Out-ring the loudest ring Jan has ever rung himself.",
    tier: "gold",
    check: (c) => typeof c.janLoudest === "number" && loudest(c) > c.janLoudest,
  },
  {
    id: "silent_film",
    emoji: "🎞️",
    name: "Silent Film",
    description: "Ring so softly the microphone barely noticed. Did it even happen?",
    tier: "gold",
    secret: true,
    check: (c) => measured(c).some((r) => r.loudness < LOUD.mime),
  },
  {
    id: "out_moo_d",
    emoji: "😤",
    name: "Out-Moo'd",
    description: `Earn a 🍆 for a ring over ${LOUD.tractor} dB.`,
    tier: "gold",
    secret: true,
    check: (c) => measured(c).some((r) => r.reaction === "eggplant" && r.loudness >= LOUD.tractor),
  },
  {
    id: "inconsiderate_neighbour",
    emoji: "🌙",
    name: "Inconsiderate Neighbour",
    description: `Ring over ${LOUD.tractor} dB between 22:00 and 07:00.`,
    tier: "gold",
    secret: true,
    check: (c) => measured(c).some((r) => isNightRing(r) && r.loudness >= LOUD.tractor),
  },

  // Rhythm: gold.
  { id: "heartbeat", emoji: "💓", name: "Heartbeat", description: "Lub-dub, lub-dub, lub-dub.", tier: "gold", check: someRhythm(heartbeat) },
  { id: "four_on_the_floor", emoji: "🕺", name: "Four on the Floor", description: "Tap 8 or more perfectly even beats.", tier: "gold", check: someRhythm((t) => t.length >= 8 && steady(t, 0.1)) },
  { id: "drum_diva", emoji: "🎙️", name: "Drum Diva", description: "Get a 🍆 on a rhythm.", tier: "gold", check: someRhythm((_t, r) => r.reaction === "eggplant") },
  {
    id: "shave_and_a_haircut",
    emoji: "💈",
    name: "Shave and a Haircut",
    description: "Tap the classic. …two bits!",
    tier: "gold",
    secret: true,
    // shave, and-a, hair, cut, (rest), two, bits: onsets 2:1:1:2:4:2 eighths apart.
    check: someRhythm((t) => shaped(t, [2, 1, 1, 2, 4, 2])),
  },
  { id: "we_will_rock_you", emoji: "👏", name: "We Will Rock You", description: "Stomp, stomp, CLAP. Three times.", tier: "gold", secret: true, check: someRhythm(weWillRockYou) },
  { id: "save_our_cow", emoji: "🆘", name: "Save Our Cow", description: "Tap SOS in Morse: · · · – – – · · ·", tier: "gold", secret: true, check: someRhythm((t) => morse(t, ["...", "---", "..."])) },

  // Legendary: annoyingly complex.
  { id: "udderly_unhinged", emoji: "🌋", name: "Udderly Unhinged", description: "Reach the top of the Reign of Terror.", tier: "legendary", check: (c) => reachedLevels(c).has(5) },
  {
    id: "climbed_the_ladder",
    emoji: "🪜",
    name: "Climbed the Ladder",
    description: "Hold every Reign of Terror title at least once.",
    tier: "legendary",
    ...atLeast(5, (c) => [1, 2, 3, 4, 5].filter((l) => reachedLevels(c).has(l)).length),
  },
  { id: "perfectly_balanced", emoji: "⚖️", name: "Perfectly Balanced", description: "Have a Reign of Terror factor of exactly 50.", tier: "legendary", secret: true, check: (c) => c.terrorScore === 50 },
  {
    id: "crescendo",
    emoji: "📈",
    name: "Crescendo",
    description: "Ring tinkle, quiet, loud, obnoxious in that order, each within 10 minutes of the last.",
    tier: "legendary",
    check: (c) => sequence(c, ["tinkle", "quiet", "loud", "obnoxious"], 10 * 60_000),
  },
  {
    id: "diminuendo",
    emoji: "📉",
    name: "Diminuendo",
    description: "Ring obnoxious, loud, quiet, tinkle in that order, each within 10 minutes of the last.",
    tier: "legendary",
    check: (c) => sequence(c, ["obnoxious", "loud", "quiet", "tinkle"], 10 * 60_000),
  },
  {
    id: "palindrome",
    emoji: "🔁",
    name: "Palindrome",
    description: "Five rings in a row that read the same backwards, using at least three profiles.",
    tier: "legendary",
    secret: true,
    check: (c) => {
      const p = rung(c).map((r) => r.pattern);
      for (let i = 0; i + 5 <= p.length; i++) {
        const w = p.slice(i, i + 5);
        if (w.join() === [...w].reverse().join() && new Set(w).size >= 3) return true;
      }
      return false;
    },
  },
  {
    id: "fibonacci",
    emoji: "🌀",
    name: "Fibonacci Moo",
    description: "Ring 1, 1, 2, 3 and 5 times on five days in a row.",
    tier: "legendary",
    secret: true,
    check: (c) => {
      const m = perDay(c);
      return [...m.keys()].some((d) => [1, 1, 2, 3, 5].every((n, k) => m.get(d + k) === n));
    },
  },
  {
    id: "stubborn_as_an_ox",
    emoji: "🐂",
    name: "Stubborn as an Ox",
    description: "Get turned away 5 times in a minute, then get through anyway.",
    tier: "legendary",
    secret: true,
    check: (c) => {
      const t = [...c.refusals].sort((a, b) => a - b);
      return t.some((start, i) => {
        const fifth = t[i + 4];
        return fifth !== undefined && fifth - start <= 60_000 && rung(c).some((r) => r.requested_at > fifth && r.requested_at - fifth <= 2 * 60_000);
      });
    },
  },
  {
    id: "mime",
    emoji: "🤐",
    name: "Mime",
    description: "Send a note with at least three emoji and not a single letter.",
    tier: "legendary",
    secret: true,
    check: (c) => notes(c).some((r) => EMOJI_ONLY.test(r.note!) && (r.note!.match(PICTO)?.length ?? 0) >= 3),
  },
  { id: "war_and_peace", emoji: "📚", name: "War and Peace", description: "Use every one of a note's 140 characters.", tier: "legendary", secret: true, check: (c) => notes(c).some((r) => [...r.note!].length === 140) },
  {
    id: "did_you_have_to",
    emoji: "🌚",
    name: "Did You Have To?",
    description: "Earn a 🍆 for a ring between midnight and 5 a.m.",
    tier: "legendary",
    secret: true,
    check: (c) => reacted(c).some((r) => r.reaction === "eggplant" && zurich(r.requested_at).h < 5),
  },
  { id: "symphony", emoji: "🎻", name: "Symphony No. 20", description: "Have 20 of your rings in one wake-up medley.", tier: "legendary", ...atLeast(20, (c) => Math.max(0, ...medleySizes(c))) },
  { id: "moo_llennium", emoji: "🏛️", name: "Moo-llennium", description: "Ring 1000 times.", tier: "legendary", ...atLeast(1000, countRung) },
  { id: "overload", emoji: "💥", name: "Overload", description: "Ring so loud the microphone maxed out. The mic gave up before the cow did.", tier: "legendary", check: (c) => loudest(c) >= LOUD.overload },
  {
    id: "perfect_pitch",
    emoji: "🎛️",
    name: "Perfect Pitch",
    description: "Ring at exactly 100.0 dB.",
    tier: "legendary",
    secret: true,
    check: (c) => measured(c).some((r) => Math.round(r.loudness * 10) === 1000),
  },
  { id: "human_metronome", emoji: "🎹", name: "Human Metronome", description: "Tap 16 or more beats with under 5% wobble.", tier: "legendary", check: someRhythm((t) => t.length >= 16 && steady(t, 0.05)) },
  { id: "moo_rse_operator", emoji: "📡", name: "Moo-rse Operator", description: "Spell MOO in Morse: – – / – – – / – – –", tier: "legendary", secret: true, check: someRhythm((t) => morse(t, ["--", "---", "---"])) },
  // Redemption: legendary.
  { id: "moo_bius_strip", emoji: "♾️", name: "Moo-bius Strip", description: "Terrorise, repent, repeat: decay back to 0 ten times.", tier: "legendary", ...atLeast(10, zeroHits) },
  { id: "alpsommer", emoji: "🏔️", name: "Alpsommer", description: "Stay at 0 for 100 days straight, like a cow summering on the alp.", tier: "legendary", ...atLeast(100, longestZeroDays) },
  {
    id: "phoenix_from_the_hay",
    emoji: "🐦‍🔥",
    name: "Phoenix from the Hay",
    description: "Rise from 0 to a 👑 Cowbell Moo-narch within 24 hours.",
    tier: "legendary",
    secret: true,
    check: (c) => rebound(c, 55, DAY),
  },
];

export const ACHIEVEMENT_IDS = new Set(ACHIEVEMENTS.map((a) => a.id));
