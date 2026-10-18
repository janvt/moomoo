import { describe, expect, it } from "vitest";
import { RHYTHM, ampFor, compileRhythm, parseTaps, rhythmDurationMs, rhythmPattern } from "../src/lib/rhythm";

describe("tap rhythms", () => {
  it("accepts 2 to 40 taps within 15 s, starting at 0", () => {
    expect(parseTaps([{ t: 1000, d: 100 }, { t: 1500, d: 300 }])).toEqual([
      { t: 0, d: 100 },
      { t: 500, d: 300 },
    ]);
    expect(parseTaps([{ t: 0, d: 100 }])).toBeNull(); // one tap is not a rhythm
    expect(parseTaps(Array.from({ length: 41 }, (_, i) => ({ t: i * 100, d: 50 })))).toBeNull();
    expect(parseTaps([{ t: 0, d: 50 }, { t: RHYTHM.maxSpanMs + 1, d: 50 }])).toBeNull();
    expect(parseTaps([{ t: 500, d: 50 }, { t: 400, d: 50 }])).toBeNull(); // out of order
    expect(parseTaps([{ t: 0, d: -1 }, { t: 10, d: 5 }])).toBeNull();
    expect(parseTaps([{ t: 0, d: "x" }, { t: 10, d: 5 }])).toBeNull();
    expect(parseTaps("nope")).toBeNull();
  });

  it("turns longer presses into bigger swings", () => {
    expect(ampFor(0)).toBe(RHYTHM.ampMin);
    expect(ampFor(RHYTHM.softMs)).toBe(RHYTHM.ampMin);
    expect(ampFor(2000)).toBe(RHYTHM.ampMax);
    expect(ampFor(290)).toBeGreaterThan(ampFor(150));
  });

  it("takes the swing's travel time off the wait, so hits land on the beat", () => {
    const taps = [
      { t: 0, d: 50 },
      { t: 1000, d: 50 },
      { t: 1100, d: 50 }, // faster than the bell can swing
    ];
    const steps = compileRhythm(taps);
    expect(steps.map((s) => s.amp)).toEqual([35, 35, 35]);
    // 70 steps at 8000 steps/s² never reaches full speed: 2 × √(70 / 8000) s ≈ 187 ms.
    expect(steps[0].gap).toBe(1000 - 187);
    expect(steps[1].gap).toBe(0); // can't be early, lands a little late
    expect(steps[2].gap).toBe(0);
    expect(rhythmPattern(steps)).toBe("rhythm:35-813,35-0,35-0");
    // First swing out, two swings across, back to centre, plus settles.
    expect(rhythmDurationMs(steps)).toBeGreaterThan(1100);
    expect(rhythmDurationMs(steps)).toBeLessThan(2000);
  });

  it("never asks the firmware to wait longer than it accepts", () => {
    const steps = compileRhythm([
      { t: 0, d: 50 },
      { t: 10_000, d: 50 },
    ]);
    expect(steps[0].gap).toBe(RHYTHM.maxGapMs);
  });
});
