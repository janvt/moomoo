/**
 * The Viehschau: achievements ("rosettes") for friends, from "ring once" to "your daily
 * ring counts were the Fibonacci sequence". Each one is a pure predicate over
 * her history (see AchievementContext), so they're easy to add and to test.
 * Times are Europe/Zurich, where the bell hangs.
 */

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
const EMOJI_ONLY = /^(?:[\p{Extended_Pictographic}\p{Emoji_Component}‍️]|\s)+$/u;
const PICTO = /\p{Extended_Pictographic}/gu;

// ---------- the list ----------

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

  // Silver: getting into it.
  { id: "night_owl", emoji: "🦉", name: "Night Owl", description: "Ring between 2 and 4 a.m.", tier: "silver", check: someRung((z) => z.h === 2 || z.h === 3) },
  { id: "early_bird", emoji: "🐓", name: "Early Bird", description: "Ring between 5 and 6 a.m.", tier: "silver", check: someRung((z) => z.h === 5) },
  { id: "sleep_disturber", emoji: "😴", name: "Sleep Disturber", description: "Try 5 times while Jan sleeps.", tier: "silver", ...atLeast(5, (c) => reasonCount(c, "asleep")) },
  { id: "alarm_clock", emoji: "⏰", name: "Human Alarm Clock", description: "Have a ring played in Jan's wake-up medley.", tier: "silver", check: (c) => medleySizes(c).length > 0 },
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
];

export const ACHIEVEMENT_IDS = new Set(ACHIEVEMENTS.map((a) => a.id));
