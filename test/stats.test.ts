import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reliabilityStats, ringStats } from "../src/lib/stats";
import { call, haPush, makeUser } from "./helpers";

const at = (iso: string) => Date.parse(iso);

async function ring(
  userId: string,
  pattern: string,
  status: string,
  requested: number,
  opts: { resolvedAfterMs?: number; reason?: string; reaction?: string; reactedAfterMs?: number } = {},
) {
  const resolved = requested + (opts.resolvedAfterMs ?? 1500);
  await env.DB.prepare(
    "INSERT INTO rings (id, user_id, pattern, status, reason, requested_at, resolved_at, reaction, reacted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      crypto.randomUUID(),
      userId,
      pattern,
      status,
      opts.reason ?? null,
      requested,
      resolved,
      opts.reaction ?? null,
      opts.reaction ? resolved + (opts.reactedAfterMs ?? 60_000) : null,
    )
    .run();
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rings"),
    env.DB.prepare("DELETE FROM audit_log"),
    env.DB.prepare("UPDATE device_state SET sleep = NULL, home = NULL, muted = NULL, online = NULL, updated_at = NULL"),
  ]);
});
afterEach(() => vi.restoreAllMocks());

describe("ring stats", () => {
  // Noon in Zurich on 2 Oct 2026 (CEST, UTC+2).
  const now = at("2026-10-02T12:00:00+02:00");

  it("counts rings, favourite, weeks, busiest hour and streaks in Zurich time", async () => {
    const { id } = await makeUser("s-counts");
    // A three-day streak ending yesterday, all at 21:xx Zurich time.
    await ring(id, "obnoxious", "rung", at("2026-09-29T21:05:00+02:00"));
    await ring(id, "obnoxious", "rung", at("2026-09-30T21:40:00+02:00"));
    await ring(id, "loud", "rung", at("2026-10-01T21:59:00+02:00"));
    // An older two-day streak, outside this week.
    await ring(id, "tinkle", "rung", at("2026-09-20T08:00:00+02:00"));
    await ring(id, "tinkle", "rung", at("2026-09-21T08:00:00+02:00"));
    // Not rung: doesn't count towards totals or streaks.
    await ring(id, "obnoxious", "failed", at("2026-09-25T10:00:00+02:00"));

    const s = await ringStats(env, id, now);
    expect(s.total_rung).toBe(5);
    expect(s.by_pattern).toEqual({ tinkle: 2, quiet: 0, loud: 1, obnoxious: 2 });
    expect(["obnoxious", "tinkle"]).toContain(s.favourite);
    expect(s.this_week).toBe(3);
    expect(s.last_week).toBe(2);
    expect(s.busiest_hour).toBe(21);
    expect(s.busiest_hour_count).toBe(3);
    expect(s.longest_streak_days).toBe(3);
    expect(s.current_streak_days).toBe(3);
    expect(s.first_ring_at).toBe(at("2026-09-20T08:00:00+02:00"));
  });

  it("breaks the current streak after a full day without a ring", async () => {
    const { id } = await makeUser("s-broken");
    await ring(id, "quiet", "rung", at("2026-09-28T12:00:00+02:00"));
    await ring(id, "quiet", "rung", at("2026-09-29T12:00:00+02:00"));
    const s = await ringStats(env, id, now);
    expect(s.longest_streak_days).toBe(2);
    expect(s.current_streak_days).toBe(0);
  });

  it("counts sleep denials from HA's reason code and site refusals from the audit log", async () => {
    const { id, cookie } = await makeUser("s-asleep");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));

    const { ring: r }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "loud" })).json();
    await haPush({ type: "ring_result", ring_id: r.id, status: "denied", reason: "asleep", message: "Jan is asleep." });
    // Denied rings don't start the site's cooldown, so this one goes through to HA.
    const { ring: r2 }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "quiet" })).json();
    await haPush({ type: "ring_result", ring_id: r2.id, status: "rung" });
    // Now the cooldown is active: two refusals by the site.
    expect((await call(cookie, "POST", "/api/ring", { pattern: "quiet" })).status).toBe(429);
    expect((await call(cookie, "POST", "/api/ring", { pattern: "tinkle" })).status).toBe(429);

    const s = await ringStats(env, id);
    expect(s.tried_while_asleep).toBe(1);
    expect(s.denied_total).toBe(1);
    expect(s.refused).toEqual({ cooldown: 2 });
    expect(s.refused_total).toBe(2);
  });

  it("scopes friends to their own rings and gives Jan everyone's", async () => {
    const a = await makeUser("s-a");
    const b = await makeUser("s-b");
    const jan = await makeUser("s-jan", "admin");
    await ring(a.id, "loud", "rung", now - 1000);
    await ring(b.id, "loud", "rung", now - 2000);
    expect(((await (await call(a.cookie, "GET", "/api/stats")).json()) as any).total_rung).toBe(1);
    expect(((await (await call(jan.cookie, "GET", "/api/stats")).json()) as any).total_rung).toBe(2);
  });
});

describe("reaction stats", () => {
  it("counts Jan's reactions on friends' rings that rang", async () => {
    const elly = await makeUser("rs-elly");
    const jan = await makeUser("rs-jan", "admin");
    const now = Date.now();
    await ring(elly.id, "loud", "rung", now - 50_000, { reaction: "fire", reactedAfterMs: 30_000 });
    await ring(elly.id, "obnoxious", "rung", now - 40_000, { reaction: "fire", reactedAfterMs: 90_000 });
    await ring(elly.id, "tinkle", "rung", now - 30_000, { reaction: "heart", reactedAfterMs: 600_000 });
    await ring(elly.id, "quiet", "rung", now - 20_000);
    // Neither of these can get a reaction, so they don't count towards the rate.
    await ring(elly.id, "quiet", "denied", now - 10_000, { reason: "asleep" });
    await ring(jan.id, "loud", "rung", now - 5_000);

    const mine = await ringStats(env, elly.id);
    expect(mine.reactions).toMatchObject({
      total: 3,
      reactable: 4,
      favourite: "fire",
      by_reaction: { heart: 1, fire: 2, joy: 0, eggplant: 0 },
      median_reaction_ms: 90_000,
    });
    const everyone = await ringStats(env, null);
    expect(everyone.reactions.reactable).toBe(4);
  });

  it("is empty before any reaction", async () => {
    const elly = await makeUser("rs-elly2");
    await ring(elly.id, "loud", "rung", Date.now());
    const s = await ringStats(env, elly.id);
    expect(s.reactions).toMatchObject({ total: 0, reactable: 1, favourite: null, median_reaction_ms: null });
  });
});

describe("reliability", () => {
  it("summarises outcomes and HA response times", async () => {
    const { id } = await makeUser("r-out");
    const now = Date.now();
    await ring(id, "quiet", "rung", now - 60_000, { resolvedAfterMs: 1000 });
    await ring(id, "quiet", "rung", now - 50_000, { resolvedAfterMs: 2000 });
    await ring(id, "quiet", "denied", now - 40_000, { resolvedAfterMs: 3000 });
    await ring(id, "quiet", "lost", now - 30_000, { resolvedAfterMs: 45_000 });
    const r = await reliabilityStats(env);
    expect(r.outcomes_30d).toEqual({ rung: 2, denied: 1, failed: 0, lost: 1 });
    // Lost rings never got an answer, so they don't count towards response time.
    expect(r.median_response_ms).toBe(2000);
    expect(r.p90_response_ms).toBe(3000);
  });

  it("records an outage when HA comes back after going quiet", async () => {
    await haPush({ type: "state", sleep: false, online: true });
    expect((await reliabilityStats(env)).last_outage).toBeNull();
    await env.DB.prepare("UPDATE device_state SET updated_at = updated_at - 7200000").run();
    expect((await reliabilityStats(env)).current_outage_since).not.toBeNull();

    await haPush({ type: "state", sleep: false, online: true });
    const r = await reliabilityStats(env);
    expect(r.current_outage_since).toBeNull();
    expect(r.last_outage!.duration_ms).toBeGreaterThanOrEqual(7_200_000);
  });

  it("is admin only", async () => {
    const { cookie } = await makeUser("r-friend");
    expect((await call(cookie, "GET", "/api/admin/reliability")).status).toBe(403);
  });
});
