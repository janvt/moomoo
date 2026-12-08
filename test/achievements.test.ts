import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACHIEVEMENTS, type AchRing, type AchievementContext } from "../src/lib/achievements";
import { TERROR } from "../src/lib/terror";
import { evaluateAchievements } from "../src/lib/trophies";
import { fakeDevice } from "./device";
import { call, makeUser } from "./helpers";

const Z = (iso: string) => Date.parse(iso); // write times with an explicit Zurich offset
const MIN = 60_000;
const DAY = 86_400_000;

const r = (at: number, o: Partial<AchRing> = {}): AchRing => ({
  pattern: "loud",
  status: "rung",
  reason: null,
  requested_at: at,
  resolved_at: at + 500,
  reaction: null,
  reacted_at: null,
  note: null,
  medley_id: null,
  ...o,
});
const ctx = (o: Partial<AchievementContext> = {}): AchievementContext => ({
  now: Z("2026-10-02T12:00:00+02:00"),
  rings: [],
  refusals: [],
  terrorScore: 0,
  terrorEvents: [],
  terrorLevel: 0,
  pushDevices: 0,
  ...o,
  // keep rings sorted, like the real query
  ...(o.rings ? { rings: [...o.rings].sort((a, b) => a.requested_at - b.requested_at) } : {}),
});
const has = (id: string, c: AchievementContext) => ACHIEVEMENTS.find((a) => a.id === id)!.check(c);
const progress = (id: string, c: AchievementContext) => ACHIEVEMENTS.find((a) => a.id === id)!.progress!(c);
const T0 = Z("2026-10-01T12:00:00+02:00");

describe("achievement definitions", () => {
  it("are unique and complete", () => {
    expect(new Set(ACHIEVEMENTS.map((a) => a.id)).size).toBe(ACHIEVEMENTS.length);
    for (const a of ACHIEVEMENTS) {
      expect(a.emoji && a.name && a.description).toBeTruthy();
      expect(["bronze", "silver", "gold", "legendary"]).toContain(a.tier);
      expect(has(a.id, ctx())).toBe(false); // nothing for an empty history
    }
  });

  it("rewards decaying back to 0, and staying there", () => {
    // One unreacted loud ring at noon is 1 point (score 6): back at 0 after ~8.2 days.
    const at = (days: number, o: Partial<AchRing> = {}) => r(T0 + days * DAY, o);
    const when = (days: number, rings: AchRing[], refusals: number[] = []) => ctx({ now: T0 + days * DAY, rings, refusals });

    expect(has("grazing_in_peace", when(8, [at(0)]))).toBe(false);
    expect(has("grazing_in_peace", when(8.5, [at(0)]))).toBe(true);

    expect(progress("zen_cow", when(10, [at(0)]))).toEqual([1, 7]);
    expect(has("zen_cow", when(15, [at(0)]))).toBe(false);
    expect(has("zen_cow", when(15.3, [at(0)]))).toBe(true);
    expect(has("holy_cow", when(39, [at(0)]))).toBe(true);
    expect(progress("alpsommer", when(39, [at(0)]))).toEqual([30, 100]);
    expect(has("alpsommer", when(109, [at(0)]))).toBe(true);
    // A ring in between breaks the streak: two shorter stretches don't add up.
    expect(has("zen_cow", when(25, [at(0), at(12)]))).toBe(false);

    // Counting comebacks to 0: rings 10 days apart each fade before the next.
    const tenDaysApart = (n: number) => Array.from({ length: n }, (_, i) => at(i * 10));
    expect(progress("repeat_repenter", when(25, tenDaysApart(3)))).toEqual([2, 3]);
    expect(has("repeat_repenter", when(29, tenDaysApart(3)))).toBe(true);
    expect(progress("moo_bius_strip", when(99, tenDaysApart(10)))).toEqual([10, 10]);

    // Couldn't wait an hour: a refusal 30 min after hitting 0 counts, a ring 2 h later doesn't.
    const zeroAt = T0 + 3 * DAY * Math.log2(1 / (-TERROR.scale * Math.log(0.99)));
    expect(has("couldnt_help_yourself", when(12, [at(0)], [zeroAt + 30 * MIN]))).toBe(true);
    expect(has("couldnt_help_yourself", when(12, [at(0), r(zeroAt + 120 * MIN)]))).toBe(false);
  });

  it("knows a redemption arc, a phoenix and Santa's list", () => {
    const at = (days: number, o: Partial<AchRing> = {}) => r(T0 + days * DAY, o);
    const egg = (days: number) => at(days, { pattern: "obnoxious", reaction: "eggplant", reacted_at: T0 + days * DAY + MIN });
    const when = (days: number, rings: AchRing[]) => ctx({ now: T0 + days * DAY, rings });

    // Three 🍆 obnoxious rings at once: 36 points, score 91. Fades to 0 after ~24 days.
    expect(has("redemption_arc", when(20, [egg(0), egg(0), egg(0)]))).toBe(false);
    expect(has("redemption_arc", when(25, [egg(0), egg(0), egg(0)]))).toBe(true);
    expect(has("redemption_arc", when(25, [egg(0)]))).toBe(false); // 55 is no 🔥 reign

    // At 0 by day 8.2, then one 🍆 obnoxious ring (score 55) the next day.
    expect(has("phoenix_from_the_hay", when(10, [at(0), egg(9)]))).toBe(true);
    expect(has("phoenix_from_the_hay", when(10, [at(0), at(9)]))).toBe(false);

    const dec = (iso: string, rings: AchRing[]) => ctx({ now: Z(iso), rings });
    const ring1Dec = r(Z("2026-12-01T12:00:00+01:00"));
    expect(has("nice_list", dec("2026-12-26T12:00:00+01:00", [ring1Dec]))).toBe(true);
    expect(has("nice_list", dec("2026-12-25T07:00:00+01:00", [ring1Dec]))).toBe(false); // Santa hasn't looked yet
    // A ring on Christmas Eve: still on the naughty list in the morning.
    expect(has("nice_list", dec("2026-12-26T12:00:00+01:00", [ring1Dec, r(Z("2026-12-24T20:00:00+01:00"))]))).toBe(false);
  });

  it("hears how loud she rang", () => {
    const at = (i: number, loudness: number | null, o: Partial<AchRing> = {}) => r(T0 + i * MIN, { loudness, ...o });
    // Rings without a measurement don't count for any of them.
    expect(has("mic_check", ctx({ rings: [at(0, null)] }))).toBe(false);
    expect(has("mic_check", ctx({ rings: [at(0, 85)] }))).toBe(true);
    expect(has("mic_check", ctx({ rings: [at(0, 85, { status: "denied" })] }))).toBe(false);

    expect(has("library_voice", ctx({ rings: [at(0, 76)] }))).toBe(true);
    expect(has("library_voice", ctx({ rings: [at(0, 85)] }))).toBe(false);
    expect(has("big_tinkle_energy", ctx({ rings: [at(0, 90, { pattern: "obnoxious" }), at(1, 92, { pattern: "tinkle" })] }))).toBe(true);
    expect(has("big_tinkle_energy", ctx({ rings: [at(0, 96, { pattern: "obnoxious" }), at(1, 76, { pattern: "tinkle" })] }))).toBe(false);

    expect(has("tractor_pull", ctx({ rings: [at(0, 95.2)] }))).toBe(true);
    expect(has("thunder_cow", ctx({ rings: [at(0, 99.9)] }))).toBe(false);
    expect(has("thunder_cow", ctx({ rings: [at(0, 100)] }))).toBe(true);
    expect(has("overload", ctx({ rings: [at(0, 108)] }))).toBe(true);

    // Rising tide: three in a row, each louder; an unmeasured ring in between doesn't break it.
    expect(has("rising_tide", ctx({ rings: [at(0, 80), at(1, 85), at(2, null), at(3, 90)] }))).toBe(true);
    expect(has("rising_tide", ctx({ rings: [at(0, 80), at(1, 85), at(2, 84), at(3, 90)] }))).toBe(false);
    expect(progress("rising_tide", ctx({ rings: [at(0, 80), at(1, 85), at(2, 84)] }))).toEqual([2, 3]);

    expect(has("alpine_echo", ctx({ rings: [0, 1, 2, 3, 4].map((i) => at(i, 96)) }))).toBe(true);
    expect(has("alpine_echo", ctx({ rings: [0, 1, 2, 3, 4].map((i) => at(i, i === 2 ? 90 : 96)) }))).toBe(false);

    expect(has("volume_knob", ctx({ rings: [at(0, 70), at(60, 96)] }))).toBe(true);
    expect(has("volume_knob", ctx({ rings: [r(T0, { loudness: 70 }), r(T0 + DAY, { loudness: 96 })] }))).toBe(false); // different days
    expect(has("turn_it_up", ctx({ rings: [at(0, 90)] }))).toBe(false); // nothing to beat yet
    expect(has("turn_it_up", ctx({ rings: [at(0, 90), at(1, 91)] }))).toBe(true);

    const twenty = (db: number) => Array.from({ length: 20 }, (_, i) => at(i, db));
    expect(has("loud_and_proud", ctx({ rings: twenty(93) }))).toBe(true);
    expect(has("loud_and_proud", ctx({ rings: twenty(92) }))).toBe(false);
    expect(has("loud_and_proud", ctx({ rings: twenty(99).slice(1) }))).toBe(false); // needs 20

    expect(has("louder_than_jan", ctx({ rings: [at(0, 96)] }))).toBe(false); // Jan hasn't set a bar
    expect(has("louder_than_jan", ctx({ rings: [at(0, 96)], janLoudest: 100 }))).toBe(false);
    expect(has("louder_than_jan", ctx({ rings: [at(0, 100.1)], janLoudest: 100 }))).toBe(true);

    expect(has("silent_film", ctx({ rings: [at(0, 52)] }))).toBe(true);
    expect(has("moo_point", ctx({ rings: [at(0, 68.6)] }))).toBe(true);
    expect(has("perfect_pitch", ctx({ rings: [at(0, 100)] }))).toBe(true);
    expect(has("perfect_pitch", ctx({ rings: [at(0, 100.1)] }))).toBe(false);
    expect(has("out_moo_d", ctx({ rings: [at(0, 96, { reaction: "eggplant", reacted_at: T0 + 60 * MIN })] }))).toBe(true);
    expect(has("inconsiderate_neighbour", ctx({ rings: [r(Z("2026-10-02T23:30:00+02:00"), { loudness: 96 })] }))).toBe(true);
    expect(has("inconsiderate_neighbour", ctx({ rings: [r(Z("2026-10-02T14:30:00+02:00"), { loudness: 96 })] }))).toBe(false);
  });

  it("listens to her tap rhythms", () => {
    // Taps from intervals (ms) and press lengths (one per tap, or the same for all).
    const taps = (iv: number[], d: number | number[] = 100) => {
      let t = 0;
      const press = (i: number) => (Array.isArray(d) ? d[i] : d);
      return [{ t: 0, d: press(0) }, ...iv.map((x, i) => ({ t: (t += x), d: press(i + 1) }))];
    };
    const beat = (iv: number[], d?: number | number[], o: Partial<AchRing> = {}, i = 0) =>
      r(T0 + i * MIN, { pattern: "rhythm", rhythm: JSON.stringify(taps(iv, d)), ...o });
    const hasRhythm = (id: string, ...rings: AchRing[]) => has(id, ctx({ rings }));

    expect(hasRhythm("first_beat", beat([300]))).toBe(true);
    expect(hasRhythm("first_beat", beat([300], 100, { status: "denied" }))).toBe(false);
    expect(hasRhythm("composer", beat([300], 100, { reaction: "heart", reacted_at: T0 + MIN }))).toBe(true);
    expect(hasRhythm("drum_diva", beat([300], 100, { reaction: "eggplant", reacted_at: T0 + MIN }))).toBe(true);
    expect(hasRhythm("drum_solo", beat(Array(39).fill(200)))).toBe(true);
    expect(hasRhythm("largo", beat([3000, 3000, 3000, 3000]))).toBe(true);
    expect(hasRhythm("largo", beat([3000, 3000, 3000]))).toBe(false); // only 9 s
    expect(hasRhythm("blast_beat", beat(Array(9).fill(120)))).toBe(true);
    expect(hasRhythm("blast_beat", beat(Array(9).fill(300)))).toBe(false);

    expect(hasRhythm("groundhog_day", beat([300, 600]), beat([310, 590], 100, {}, 1))).toBe(true);
    expect(hasRhythm("groundhog_day", beat([300, 600]), beat([400, 600], 100, {}, 1))).toBe(false);

    expect(hasRhythm("heartbeat", beat([150, 600, 160, 590, 150]))).toBe(true);
    expect(hasRhythm("heartbeat", beat([400, 400, 400, 400, 400]))).toBe(false);
    expect(hasRhythm("four_on_the_floor", beat(Array(7).fill(500)))).toBe(true);
    expect(hasRhythm("four_on_the_floor", beat([500, 500, 500, 500, 500, 500, 700]))).toBe(false);
    expect(hasRhythm("human_metronome", beat(Array.from({ length: 15 }, (_, i) => 500 + (i % 2 ? 10 : -10))))).toBe(true);
    expect(hasRhythm("human_metronome", beat(Array.from({ length: 15 }, (_, i) => 500 + (i % 2 ? 40 : -40))))).toBe(false);

    // Any tempo: the shape is what counts.
    for (const eighth of [120, 250]) {
      expect(hasRhythm("shave_and_a_haircut", beat([2, 1, 1, 2, 4, 2].map((x) => x * eighth)))).toBe(true);
    }
    expect(hasRhythm("shave_and_a_haircut", beat([1, 1, 1, 1, 1, 1].map((x) => x * 150)))).toBe(false);
    const stompClap = [1, 1, 2, 1, 1, 2, 1, 1].map((x) => x * 400);
    expect(hasRhythm("we_will_rock_you", beat(stompClap, [100, 100, 400, 100, 100, 400, 100, 100, 400]))).toBe(true);
    expect(hasRhythm("we_will_rock_you", beat(stompClap, 100))).toBe(false); // no claps

    // Morse: short and long presses, longer gaps between letters.
    expect(hasRhythm("save_our_cow", beat([200, 200, 500, 500, 500, 800, 200, 200], [100, 100, 100, 400, 400, 400, 100, 100, 100]))).toBe(true);
    expect(hasRhythm("save_our_cow", beat([200, 200, 500, 500, 500, 800, 200, 200], 100))).toBe(false); // no dashes
    expect(hasRhythm("moo_rse_operator", beat([500, 1200, 500, 500, 1200, 500, 500], 350))).toBe(true);
    expect(hasRhythm("moo_rse_operator", beat([500, 500, 500, 500, 500, 500, 500], 350))).toBe(false); // no letter gaps

    // Broken or missing taps never count.
    expect(hasRhythm("first_beat", r(T0, { pattern: "rhythm", rhythm: "not json" }))).toBe(false);
  });

  it("counts only rings that actually rang", () => {
    expect(has("first_moo", ctx({ rings: [r(T0, { status: "denied" })] }))).toBe(false);
    expect(has("first_moo", ctx({ rings: [r(T0)] }))).toBe(true);
    expect(progress("bell_ringer", ctx({ rings: [r(T0), r(T0 + 1), r(T0 + 2, { status: "failed" })] }))).toEqual([2, 10]);
  });

  it("knows the clock, in Zurich time", () => {
    expect(has("night_owl", ctx({ rings: [r(Z("2026-10-02T03:30:00+02:00"))] }))).toBe(true);
    expect(has("night_owl", ctx({ rings: [r(Z("2026-10-02T04:00:00+02:00"))] }))).toBe(false);
    expect(has("leet", ctx({ rings: [r(Z("2026-10-02T13:37:59+02:00"))] }))).toBe(true);
    expect(has("pi_moo", ctx({ rings: [r(Z("2026-10-02T15:14:00+02:00"))] }))).toBe(true);
    expect(has("cinderella", ctx({ rings: [r(Z("2026-10-03T00:00:30+02:00"))] }))).toBe(true);
    expect(has("unlucky_moo", ctx({ rings: [r(Z("2026-11-13T10:00:00+01:00"))] }))).toBe(true); // a Friday
    expect(has("swiss_birthday", ctx({ rings: [r(Z("2027-08-01T20:00:00+02:00"))] }))).toBe(true);
    expect(has("moo_year", ctx({ rings: [r(Z("2027-01-01T00:12:00+01:00"))] }))).toBe(true);
    // A queued 3 a.m. try that plays at wake-up still counts as 3 a.m.
    expect(has("night_owl", ctx({ rings: [r(Z("2026-10-02T03:10:00+02:00"), { reason: "asleep", medley_id: "m" })] }))).toBe(true);
  });

  it("tracks streaks and weekends", () => {
    const days = (n: number) => Array.from({ length: n }, (_, i) => r(T0 + i * DAY));
    expect(has("creature_of_habit", ctx({ rings: days(6) }))).toBe(false);
    expect(has("creature_of_habit", ctx({ rings: days(7) }))).toBe(true);
    expect(progress("ruminant_routine", ctx({ rings: days(7) }))).toEqual([7, 30]);
    const sat = Z("2026-10-03T18:00:00+02:00");
    expect(has("weekend_warrior", ctx({ rings: [r(sat), r(sat + DAY)] }))).toBe(true);
    expect(has("weekend_warrior", ctx({ rings: [r(sat), r(sat + 2 * DAY)] }))).toBe(false);
  });

  it("reads Jan's reactions", () => {
    const re = (at: number, reaction: string, after = 30 * MIN) => r(at, { reaction, reacted_at: at + after });
    expect(has("oops", ctx({ rings: [re(T0, "eggplant")] }))).toBe(true);
    expect(has("quick_draw", ctx({ rings: [re(T0, "heart", 45_000)] }))).toBe(true);
    expect(has("quick_draw", ctx({ rings: [re(T0, "heart", 5 * MIN)] }))).toBe(false);
    const four = ["heart", "fire", "joy", "eggplant"];
    expect(has("full_house", ctx({ rings: four.map((x, i) => re(T0 + i * 30 * DAY, x)) }))).toBe(true);
    expect(has("jackpot", ctx({ rings: four.map((x, i) => re(T0 + i * 30 * DAY, x)) }))).toBe(false);
    expect(has("jackpot", ctx({ rings: four.map((x, i) => re(T0 + i * DAY, x)) }))).toBe(true);
    expect(has("eggplant_express", ctx({ rings: [0, 2, 6].map((d) => re(T0 + d * DAY, "eggplant")) }))).toBe(true);
    expect(has("eggplant_express", ctx({ rings: [0, 4, 8].map((d) => re(T0 + d * DAY, "eggplant")) }))).toBe(false);
    expect(has("did_you_have_to", ctx({ rings: [re(Z("2026-10-02T01:00:00+02:00"), "eggplant")] }))).toBe(true);
    const ignored = Array.from({ length: 10 }, (_, i) => r(T0 + i * MIN));
    expect(has("left_on_read", ctx({ rings: ignored }))).toBe(true);
    expect(has("left_on_read", ctx({ rings: [...ignored.slice(0, 5), re(T0 + 5 * MIN + 1, "fire"), ...ignored.slice(5)] }))).toBe(false);
  });

  it("recognises the musical ones", () => {
    const seq = (ps: string[], gap = 2 * MIN) => ps.map((pattern, i) => r(T0 + i * gap, { pattern }));
    expect(has("crescendo", ctx({ rings: seq(["tinkle", "quiet", "loud", "obnoxious"]) }))).toBe(true);
    expect(has("crescendo", ctx({ rings: seq(["tinkle", "quiet", "loud", "obnoxious"], 11 * MIN) }))).toBe(false);
    expect(has("diminuendo", ctx({ rings: seq(["obnoxious", "loud", "quiet", "tinkle"]) }))).toBe(true);
    expect(has("palindrome", ctx({ rings: seq(["tinkle", "loud", "obnoxious", "loud", "tinkle"]) }))).toBe(true);
    expect(has("palindrome", ctx({ rings: seq(["loud", "tinkle", "loud", "tinkle", "loud"]) }))).toBe(false); // only 2 profiles
    expect(has("triple_tap", ctx({ rings: [r(T0), r(T0 + 15_000), r(T0 + 40_000)] }))).toBe(true);
    expect(has("triple_tap", ctx({ rings: [r(T0), r(T0 + 15_000), r(T0 + 50_000)] }))).toBe(false);
  });

  it("computes Fibonacci days", () => {
    const fib = [1, 1, 2, 3, 5].flatMap((n, d) => Array.from({ length: n }, (_, k) => r(T0 + d * DAY + k * MIN)));
    expect(has("fibonacci", ctx({ rings: fib }))).toBe(true);
    expect(has("fibonacci", ctx({ rings: fib.slice(0, -1) }))).toBe(false); // 1,1,2,3,4
  });

  it("handles the wake-up medley ones", () => {
    const medley = (n: number) => Array.from({ length: n }, (_, i) => r(T0 + i * MIN, { medley_id: "m1", reason: "asleep" }));
    expect(has("alarm_clock", ctx({ rings: medley(1) }))).toBe(true);
    expect(has("medley_maestro", ctx({ rings: medley(4) }))).toBe(false);
    expect(has("medley_maestro", ctx({ rings: medley(5) }))).toBe(true);
    expect(progress("symphony", ctx({ rings: medley(5) }))).toEqual([5, 20]);
    expect(has("sleep_disturber", ctx({ rings: medley(5) }))).toBe(true);
  });

  it("knows about refusals, patience and stubbornness", () => {
    expect(progress("barn_door", ctx({ refusals: [T0, T0 + 1] }))).toEqual([2, 10]);
    expect(has("patience_of_a_cow", ctx({ rings: [r(T0), r(T0 + 8 * DAY)] }))).toBe(true);
    expect(has("patience_of_a_cow", ctx({ rings: [r(T0), r(T0 + 8 * DAY, { status: "denied" })] }))).toBe(false);
    const refusals = [0, 10, 20, 30, 40].map((s) => T0 + s * 1000);
    expect(has("stubborn_as_an_ox", ctx({ refusals, rings: [r(T0 + 90_000)] }))).toBe(true);
    expect(has("stubborn_as_an_ox", ctx({ refusals, rings: [r(T0 + 10 * MIN)] }))).toBe(false);
  });

  it("reads notes", () => {
    expect(has("mime", ctx({ rings: [r(T0, { note: "🐄 🔔 🍆" })] }))).toBe(true);
    expect(has("mime", ctx({ rings: [r(T0, { note: "🐄 🔔 moo" })] }))).toBe(false);
    expect(has("mime", ctx({ rings: [r(T0, { note: "🐄🔔" })] }))).toBe(false);
    expect(has("war_and_peace", ctx({ rings: [r(T0, { note: "🐄".repeat(140) })] }))).toBe(true);
    expect(has("war_and_peace", ctx({ rings: [r(T0, { note: "🐄".repeat(139) })] }))).toBe(false);
  });

  it("follows the Reign of Terror", () => {
    expect(has("moo_narch", ctx({ terrorLevel: 3 }))).toBe(true);
    expect(has("moo_narch", ctx({ terrorEvents: [{ kind: "promoted", to: 4, at: T0 }] }))).toBe(true);
    expect(has("perfectly_balanced", ctx({ terrorScore: 50 }))).toBe(true);
    const ladder = [1, 2, 3, 4, 5].map((to) => ({ kind: "promoted" as const, to, at: T0 }));
    expect(has("climbed_the_ladder", ctx({ terrorEvents: ladder }))).toBe(true);
    expect(has("udderly_unhinged", ctx({ terrorEvents: ladder }))).toBe(true);
    expect(
      has("comeback_kid", ctx({ terrorEvents: [{ kind: "promoted", to: 3, at: T0 }, { kind: "demoted", to: 2, at: T0 + DAY }, { kind: "promoted", to: 3, at: T0 + 2 * DAY }] })),
    ).toBe(true);
  });
});

describe("the Viehschau", () => {
  let topics: string[] = [];
  let bodies: Uint8Array[] = [];
  beforeEach(() => {
    topics = [];
    bodies = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://web.push.apple.com/")) {
        topics.push(new Headers(init?.headers).get("topic") ?? "");
        bodies.push(new Uint8Array(init?.body as ArrayBuffer));
        return new Response(null, { status: 201 });
      }
      return realFetch(input, init);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  async function ellyWithPhone(name: string) {
    const u = await makeUser(name);
    const dev = await fakeDevice();
    await env.DB.prepare("INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(dev.subscription.endpoint, u.id, dev.subscription.keys.p256dh, dev.subscription.keys.auth, Date.now())
      .run();
    return { ...u, dev };
  }
  const ringRow = (userId: string, at: number, o: Record<string, unknown> = {}) =>
    env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, resolved_at, note) VALUES (?, ?, ?, 'rung', ?, ?, ?)")
      .bind(crypto.randomUUID(), userId, o.pattern ?? "tinkle", at, at, o.note ?? null)
      .run();

  it("unlocks once, pushing each new achievement", async () => {
    const e = await ellyWithPhone("t-elly");
    const now = Date.now();
    await ringRow(e.id, now - MIN, { pattern: "tinkle" });
    // First Moo, Tinkle Toes and Always On at once: bundled into one push.
    expect((await evaluateAchievements(env, e.id, now)).sort()).toEqual(["always_on", "first_moo", "tinkle_toes"]);
    expect(await e.dev.decrypt(bodies[0])).toMatchObject({ title: "🎀 3 rosettes at the Viehschau!" });

    // Nothing new: nothing pushed. Then one new: its own push.
    expect(await evaluateAchievements(env, e.id, now)).toEqual([]);
    await ringRow(e.id, now, { note: "moo" });
    expect(await evaluateAchievements(env, e.id, now)).toEqual(["pen_pal"]);
    expect(await e.dev.decrypt(bodies[1])).toMatchObject({ title: "🎀 New rosette at the Viehschau!", body: "Pen Pal ✉️: Send a ring with a note." });
    expect(topics.every((t) => t.startsWith("achievement"))).toBe(true);
  });

  it("shows the Viehschau with secrets hidden until earned, and progress", async () => {
    const e = await ellyWithPhone("t-elly2");
    await ringRow(e.id, Date.now() - MIN);
    await evaluateAchievements(env, e.id);
    const barn: any = await (await call(e.cookie, "GET", "/api/achievements")).json();
    expect(barn.total).toBe(ACHIEVEMENTS.length);
    expect(barn.unlocked).toBe(barn.achievements.filter((a: any) => a.unlocked_at).length);
    const oops = barn.achievements.find((a: any) => a.id === "oops");
    expect(oops).toMatchObject({ name: "???", emoji: "❓", secret: true, unlocked_at: null });
    expect(barn.achievements.find((a: any) => a.id === "bell_ringer").progress).toEqual([1, 10]);
    expect(barn.achievements.find((a: any) => a.id === "first_moo").progress).toBeNull(); // done: no bar
  });

  it("celebrates new ones on her page once", async () => {
    const e = await ellyWithPhone("t-elly3");
    await ringRow(e.id, Date.now() - MIN);
    await evaluateAchievements(env, e.id);
    const me: any = await (await call(e.cookie, "GET", "/api/me")).json();
    expect(me.unseen_achievements).toEqual(expect.arrayContaining(["first_moo", "always_on"]));
    await call(e.cookie, "POST", "/api/achievements/seen", { ids: me.unseen_achievements });
    expect(((await (await call(e.cookie, "GET", "/api/me")).json()) as any).unseen_achievements).toEqual([]);
  });

  it("shows Jan every friend's Viehschau, secrets hidden unless he reveals them", async () => {
    const jan = await makeUser("t-jan-v", "admin");
    const e = await ellyWithPhone("t-elly-v");
    await ringRow(e.id, Date.now() - MIN);
    await evaluateAchievements(env, e.id);
    const find = (body: any) => body.friends.find((f: any) => f.id === e.id);

    const hidden = find(await (await call(jan.cookie, "GET", "/api/admin/viehschau")).json());
    expect(hidden).toMatchObject({ name: "t-elly-v", total: ACHIEVEMENTS.length });
    expect(hidden.unlocked).toBeGreaterThan(0);
    expect(hidden.achievements.find((a: any) => a.id === "oops").name).toBe("???");

    const revealed = find(await (await call(jan.cookie, "GET", "/api/admin/viehschau?reveal=1")).json());
    expect(revealed.achievements.find((a: any) => a.id === "oops")).toMatchObject({ name: "Oops.", unlocked_at: null });

    expect((await call(e.cookie, "GET", "/api/admin/viehschau?reveal=1")).status).toBe(403);
  });

  it("lets Jan recompute every friend's rosettes on demand", async () => {
    const jan = await makeUser("t-jan-r", "admin");
    const e = await ellyWithPhone("t-elly-r");
    await ringRow(e.id, Date.now() - MIN);

    const first: any = await (await call(jan.cookie, "POST", "/api/admin/viehschau/recompute")).json();
    const mine = first.friends.find((f: any) => f.id === e.id);
    expect(mine.unlocked).toEqual(expect.arrayContaining(["first_moo"]));
    expect(first.unlocked).toBeGreaterThanOrEqual(mine.unlocked.length);
    // Unlocks are permanent: a second run finds nothing new for her.
    const again: any = await (await call(jan.cookie, "POST", "/api/admin/viehschau/recompute")).json();
    expect(again.friends.find((f: any) => f.id === e.id).unlocked).toEqual([]);
    const logged = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'achievements.recompute' AND actor_id = ?").bind(jan.id).first<{ n: number }>();
    expect(logged?.n).toBe(2);

    expect((await call(e.cookie, "POST", "/api/admin/viehschau/recompute")).status).toBe(403);
  });

  it("never gives Jan achievements", async () => {
    const jan = await makeUser("t-jan", "admin");
    await ringRow(jan.id, Date.now());
    expect(await evaluateAchievements(env, jan.id)).toEqual([]);
  });
});
