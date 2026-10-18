/**
 * Tap rhythms: she taps a rhythm on her phone, the bell plays it back.
 *
 * The page records each tap as { t: ms since the first tap, d: how long the
 * finger stayed down }. A longer press means a bigger swing. The bell can't
 * strike on command: each hit is a swing out to alternating sides, and the
 * clapper strikes as the bell turns around. So the hit lands when the swing
 * arrives, and the travel time is taken off the wait before it. Hits faster
 * than the bell can swing simply land late.
 *
 * The firmware clamps everything again (esphome/moomoo.yaml, script `rhythm`);
 * the motion constants below mirror its substitutions.
 */

export const RHYTHM = {
  /** Firmware substitutions rhythm_speed / rhythm_accel / rhythm_amp_min / rhythm_amp_max / rhythm_max_hits. */
  speed: 1200,
  accel: 8000,
  ampMin: 35,
  ampMax: 80,
  maxHits: 40,
  /** Longest rhythm she may tap, first to last tap. */
  maxSpanMs: 15_000,
  /** Press lengths mapped onto ampMin..ampMax: up to softMs is the softest swing, from hardMs the biggest. */
  softMs: 80,
  hardMs: 500,
  /** Longest single wait the firmware accepts. */
  maxGapMs: 3000,
};

export interface Tap {
  /** ms since the first tap. */
  t: number;
  /** ms the finger stayed down. */
  d: number;
}

export interface RhythmStep {
  /** How far the swing goes out, in steps. */
  amp: number;
  /** ms to wait at the turn before swinging into the next hit. */
  gap: number;
}

/** ms for a trapezoidal move of `d` steps (same formula as the firmware). */
function moveMs(d: number) {
  const { speed: v, accel: a } = RHYTHM;
  const dFull = (v * v) / a;
  return 1000 * (d >= dFull ? d / v + v / a : 2 * Math.sqrt(d / a));
}

/** Her taps, validated and normalised (first tap at 0), or null if they don't make a rhythm. */
export function parseTaps(raw: unknown): Tap[] | null {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > RHYTHM.maxHits) return null;
  const taps: Tap[] = [];
  for (const x of raw) {
    if (typeof x !== "object" || x === null) return null;
    const { t, d } = x as { t?: unknown; d?: unknown };
    if (typeof t !== "number" || typeof d !== "number" || !Number.isFinite(t) || !Number.isFinite(d) || d < 0) return null;
    taps.push({ t, d: Math.min(d, 5000) });
  }
  const t0 = taps[0].t;
  for (let i = 0; i < taps.length; i++) {
    taps[i].t = Math.round(taps[i].t - t0);
    if (i > 0 && taps[i].t < taps[i - 1].t) return null;
  }
  return taps.at(-1)!.t <= RHYTHM.maxSpanMs ? taps : null;
}

/** Swing size for a press of `d` ms. */
export function ampFor(d: number) {
  const { softMs, hardMs, ampMin, ampMax } = RHYTHM;
  const s = Math.min(1, Math.max(0, (d - softMs) / (hardMs - softMs)));
  return Math.round(ampMin + s * (ampMax - ampMin));
}

/** The swings that play her taps: each hit's size, and the wait after it. */
export function compileRhythm(taps: Tap[]): RhythmStep[] {
  const amps = taps.map((t) => ampFor(t.d));
  return amps.map((amp, i) => {
    if (i === amps.length - 1) return { amp, gap: 0 };
    const interval = taps[i + 1].t - taps[i].t;
    const travel = moveMs(amp + amps[i + 1]);
    return { amp, gap: Math.min(RHYTHM.maxGapMs, Math.max(0, Math.round(interval - travel))) };
  });
}

/** The pattern string sent to HA (and signed): "rhythm:amp-gap,amp-gap,…". */
export function rhythmPattern(steps: RhythmStep[]) {
  return "rhythm:" + steps.map((s) => `${s.amp}-${s.gap}`).join(",");
}

/** How long the bell will take to play it, ms (same estimate as the firmware). */
export function rhythmDurationMs(steps: RhythmStep[]) {
  let t = 350;
  steps.forEach((s, i) => {
    t += moveMs(i === 0 ? s.amp : steps[i - 1].amp + s.amp) + s.gap;
  });
  if (steps.length) t += moveMs(steps.at(-1)!.amp);
  return Math.round(t);
}
