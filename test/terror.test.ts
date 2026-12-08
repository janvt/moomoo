import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TERROR, loudnessFactor, reignOfTerror, titleFor, zeroSpells, type TerrorRing } from "../src/lib/terror";
import { call, makeUser } from "./helpers";

// Thursday 2 Oct 2026, 14:00 in Zurich (CEST): daytime.
const NOW = Date.parse("2026-10-02T14:00:00+02:00");
const DAY = 86_400_000;
const ring = (o: Partial<TerrorRing> = {}): TerrorRing => ({ pattern: "loud", status: "rung", reason: null, requested_at: NOW - 3600_000, ...o });
const score = (rings: TerrorRing[], refused: number[] = []) => reignOfTerror(rings, refused, NOW).score;

describe("reign of terror factor", () => {
  it("starts with a clean slate", () => {
    expect(reignOfTerror([], [], NOW)).toMatchObject({ score: 0, emoji: "😇", title: "Saint Moo-ritz", top: null });
  });

  it("ranks reactions by annoyance: heart < unreacted < fire < joy < eggplant", () => {
    const s = ["heart", null, "fire", "joy", "eggplant"].map((reaction) => score([ring({ reaction })]));
    expect(s).toEqual([...s].sort((a, b) => a - b));
    expect(new Set(s).size).toBe(5);
  });

  it("makes one obnoxious 🍆 an instant Cowbell Moo-narch", () => {
    const t = reignOfTerror([ring({ pattern: "obnoxious", reaction: "eggplant" })], [], NOW);
    expect(t).toMatchObject({ score: 55, title: "Cowbell Moo-narch", top: "eggplant" });
    expect(t.points).toBeCloseTo(12, 0); // 8 × 1.5, minus an hour of decay
  });

  it("scales by loudness and counts night rings extra", () => {
    expect(score([ring({ pattern: "tinkle" })])).toBeLessThan(score([ring({ pattern: "obnoxious" })]));
    const night = Date.parse("2026-10-01T23:30:00+02:00");
    const day = Date.parse("2026-10-01T14:30:00+02:00");
    expect(score([ring({ requested_at: night })])).toBeGreaterThan(score([ring({ requested_at: day })]));
  });

  it("uses the measured loudness over the profile's guess", () => {
    // 90 dB is the reference: ×1, whatever the profile.
    expect(loudnessFactor({ pattern: "tinkle", loudness: 90 })).toBe(1);
    // ×2 per +10 dB, clamped.
    expect(loudnessFactor({ pattern: "loud", loudness: 100 })).toBeCloseTo(2, 5);
    expect(loudnessFactor({ pattern: "loud", loudness: 80 })).toBeCloseTo(0.5, 5);
    expect(loudnessFactor({ pattern: "loud", loudness: 130 })).toBe(TERROR.loudness.max);
    expect(loudnessFactor({ pattern: "loud", loudness: 40 })).toBe(TERROR.loudness.min);
    // Unknown loudness: the profile decides, as before.
    expect(loudnessFactor({ pattern: "obnoxious", loudness: null })).toBe(1.5);
    expect(loudnessFactor({ pattern: "tinkle" })).toBe(0.6);

    // A tinkle that measured loud beats an obnoxious ring that measured quiet.
    expect(score([ring({ pattern: "tinkle", loudness: 100, reaction: "fire" })])).toBeGreaterThan(
      score([ring({ pattern: "obnoxious", loudness: 80, reaction: "fire" })]),
    );
  });

  it("forgives: points halve every 3 days", () => {
    expect(TERROR.halfLifeDays).toBe(3);
    const fresh = reignOfTerror([ring({ pattern: "obnoxious", reaction: "eggplant" })], [], NOW).points;
    const old = reignOfTerror([ring({ pattern: "obnoxious", reaction: "eggplant", requested_at: NOW - 3600_000 - 3 * DAY })], [], NOW).points;
    expect(Math.abs(old * 2 - fresh)).toBeLessThan(0.2); // both rounded to 0.1
  });

  it("counts tries while Jan slept and cooldown spam, but not other denials", () => {
    expect(score([ring({ status: "denied", reason: "asleep" })])).toBeGreaterThan(0);
    expect(score([ring({ status: "denied", reason: "swinging" }), ring({ status: "failed" })])).toBe(0);
    expect(score([], [NOW - 1000, NOW - 2000, NOW - 3000])).toBeGreaterThan(0);
  });

  it("decays all the way to 0 instead of lingering on 1", () => {
    // One unreacted loud ring (1 point) at 5 half-lives is ~0.03 points, raw score ~0.2.
    const stale = ring({ requested_at: NOW - 15 * DAY });
    expect(reignOfTerror([stale], [], NOW)).toMatchObject({ score: 0, title: "Saint Moo-ritz" });
    // 0.12 points is raw ~0.8: rounding alone would still show 1.
    const fading = ring({ requested_at: NOW - 3 * DAY * Math.log2(1 / 0.12) });
    expect(reignOfTerror([fading], [], NOW).score).toBe(0);
    // From raw 1 up it still rounds: 0.2 points is raw ~1.3.
    expect(reignOfTerror([ring({ requested_at: NOW - 3 * DAY * Math.log2(1 / 0.2) })], [], NOW).score).toBe(1);
  });

  it("finds every spell at 0, from the moment the score shows 0", () => {
    expect(zeroSpells([], [], NOW)).toEqual([]); // never terrorised: no redemption either
    const first = ring({ requested_at: NOW - 30 * DAY });
    const [spell] = zeroSpells([first], [], NOW);
    expect(spell).toMatchObject({ to: null, peak: 6 });
    // The spell starts exactly where the meter shows 0.
    expect(reignOfTerror([first], [], spell.from - 60_000).score).toBe(1);
    expect(reignOfTerror([first], [], spell.from + 60_000).score).toBe(0);

    // Ringing again ends it; a refusal counts too. Decaying again starts a new one.
    const again = NOW - 10 * DAY;
    const spells = zeroSpells([first], [again], NOW);
    expect(spells).toHaveLength(2);
    expect(spells[0].to).toBe(again);
    expect(spells[1]).toMatchObject({ to: null, peak: 2 });
    // Rings close together are one reign: no spell between them.
    expect(zeroSpells([first, ring({ requested_at: NOW - 29 * DAY })], [], NOW)).toHaveLength(1);
  });

  it("reports the trend against a week ago", () => {
    const t = reignOfTerror([ring({ reaction: "fire" })], [], NOW);
    expect(t.week_ago).toBe(0);
    expect(t.score).toBeGreaterThan(0);
  });

  it("counts a wake-up medley ring as an ambush, with a combo for bigger medleys", () => {
    const plain = reignOfTerror([ring()], [], NOW).points;
    const solo = reignOfTerror([ring({ medley_id: "m1" })], [], NOW).points;
    expect(solo).toBeCloseTo(plain * 1.5, 1);

    // Three rings in one medley: each ×1.5 ambush ×1.5 combo (1 + 2 × 25%).
    const trio = reignOfTerror([1, 2, 3].map(() => ring({ medley_id: "m2" })), [], NOW);
    expect(trio.points).toBeCloseTo(3 * plain * 1.5 * 1.5, 1);
    expect(trio.top).toBe("medley");

    // The combo is capped at ×2, however long the medley.
    const ten = reignOfTerror(Array.from({ length: 10 }, () => ring({ medley_id: "m3" })), [], NOW).points;
    expect(ten).toBeCloseTo(10 * plain * 1.5 * 2, 0);
  });

  it("keeps reactions in charge of a medley ring's base points", () => {
    const t = reignOfTerror([ring({ medley_id: "m4", pattern: "obnoxious", reaction: "eggplant" })], [], NOW);
    // 8 × 1.5 (obnoxious) = 12 base, plus 6 ambush bonus: 🍆 still tops it.
    expect(t.points).toBeCloseTo(18, 0); // an hour of decay: 17.8
    expect(t.top).toBe("eggplant");
  });

  it("gives no ambush bonus to medley rings that never played", () => {
    expect(score([ring({ medley_id: "m5", status: "failed", reason: "asleep" })])).toBe(score([ring({ status: "failed", reason: "asleep" })]));
  });

  it("never quite reaches 100", () => {
    const rampage = Array.from({ length: 50 }, () => ring({ pattern: "obnoxious", reaction: "eggplant" }));
    expect(reignOfTerror(rampage, [], NOW)).toMatchObject({ score: 99, title: "Udderly Unhinged" });
  });

  it("has a title for every score", () => {
    expect([0, 1, 9, 10, 30, 55, 80, 95, 99].map((s) => titleFor(s).title)).toEqual([
      "Saint Moo-ritz", // exactly 0 only
      "Moo-dest Grazer",
      "Moo-dest Grazer",
      "Udder Mischief-Maker",
      "Cattle-ist of Chaos",
      "Cowbell Moo-narch",
      "Bovine Reign of Terror",
      "Udderly Unhinged",
      "Udderly Unhinged",
    ]);
  });

  it("shows up in /api/stats, counting only friends' rings", async () => {
    const elly = await makeUser("t-elly");
    const jan = await makeUser("t-jan", "admin");
    const at = Date.now() - 60_000;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, resolved_at, reaction) VALUES (?, ?, 'obnoxious', 'rung', ?, ?, 'eggplant')").bind(crypto.randomUUID(), elly.id, at, at),
      env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, resolved_at) VALUES (?, ?, 'obnoxious', 'rung', ?, ?)").bind(crypto.randomUUID(), jan.id, at, at),
    ]);
    const mine: any = await (await call(elly.cookie, "GET", "/api/stats")).json();
    // 55 by day, 63 at night (×1.25): a moo-narch either way.
    expect(mine.terror).toMatchObject({ title: "Cowbell Moo-narch", top: "eggplant" });
    expect(mine.terror.score).toBeGreaterThanOrEqual(55);
    const all: any = await (await call(jan.cookie, "GET", "/api/stats")).json();
    expect(all.terror.points).toBe(mine.terror.points);
  });
});
