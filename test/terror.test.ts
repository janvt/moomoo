import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { reignOfTerror, titleFor, type TerrorRing } from "../src/lib/terror";
import { call, makeUser } from "./helpers";

// Thursday 2 Oct 2026, 14:00 in Zurich (CEST): daytime.
const NOW = Date.parse("2026-10-02T14:00:00+02:00");
const DAY = 86_400_000;
const ring = (o: Partial<TerrorRing> = {}): TerrorRing => ({ pattern: "loud", status: "rung", reason: null, requested_at: NOW - 3600_000, ...o });
const score = (rings: TerrorRing[], refused: number[] = []) => reignOfTerror(rings, refused, NOW).score;

describe("reign of terror factor", () => {
  it("starts as a moo-dest grazer", () => {
    expect(reignOfTerror([], [], NOW)).toMatchObject({ score: 0, title: "Moo-dest Grazer", top: null });
  });

  it("ranks reactions by annoyance: heart < unreacted < fire < joy < eggplant", () => {
    const s = ["heart", null, "fire", "joy", "eggplant"].map((reaction) => score([ring({ reaction })]));
    expect(s).toEqual([...s].sort((a, b) => a - b));
    expect(new Set(s).size).toBe(5);
  });

  it("makes one obnoxious 🍆 an instant Cowbell Moo-narch", () => {
    const t = reignOfTerror([ring({ pattern: "obnoxious", reaction: "eggplant" })], [], NOW);
    expect(t).toMatchObject({ score: 55, title: "Cowbell Moo-narch", top: "eggplant", points: 12 });
  });

  it("scales by loudness and counts night rings extra", () => {
    expect(score([ring({ pattern: "tinkle" })])).toBeLessThan(score([ring({ pattern: "obnoxious" })]));
    const night = Date.parse("2026-10-01T23:30:00+02:00");
    const day = Date.parse("2026-10-01T14:30:00+02:00");
    expect(score([ring({ requested_at: night })])).toBeGreaterThan(score([ring({ requested_at: day })]));
  });

  it("forgives slowly: points halve every 7 days", () => {
    const fresh = reignOfTerror([ring({ pattern: "obnoxious", reaction: "eggplant" })], [], NOW).points;
    const old = reignOfTerror([ring({ pattern: "obnoxious", reaction: "eggplant", requested_at: NOW - 3600_000 - 7 * DAY })], [], NOW).points;
    expect(old).toBeCloseTo(fresh / 2, 1);
  });

  it("counts tries while Jan slept and cooldown spam, but not other denials", () => {
    expect(score([ring({ status: "denied", reason: "asleep" })])).toBeGreaterThan(0);
    expect(score([ring({ status: "denied", reason: "swinging" }), ring({ status: "failed" })])).toBe(0);
    expect(score([], [NOW - 1000, NOW - 2000, NOW - 3000])).toBeGreaterThan(0);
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
    expect(t.points).toBeCloseTo(18, 0); // an hour of decay: 17.9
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
    expect([0, 9, 10, 30, 55, 80, 95, 99].map((s) => titleFor(s).title)).toEqual([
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
