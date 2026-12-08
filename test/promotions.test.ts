import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPromotion, levelFor } from "../src/lib/promotions";
import { fakeDevice } from "./device";
import { call, makeUser } from "./helpers";

let pushes: Uint8Array[] = [];
beforeEach(() => {
  pushes = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    // Achievement pushes (tagged "achievement…") have their own tests; don't count them here.
    if (url.startsWith("https://web.push.apple.com/") && (new Headers(init?.headers).get("topic") ?? "").startsWith("achievement")) {
      return new Response(null, { status: 201 });
    }
    if (url.startsWith("https://web.push.apple.com/")) {
      pushes.push(new Uint8Array(init?.body as ArrayBuffer));
      return new Response(null, { status: 201 });
    }
    return realFetch(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());

// 14:00 Zurich (daytime) and 03:00 Zurich (night) on 2 Oct 2026.
const DAY = Date.parse("2026-10-02T14:00:00+02:00");
const NIGHT = Date.parse("2026-10-03T03:00:00+02:00");

async function elly(name: string) {
  const u = await makeUser(name);
  const dev = await fakeDevice();
  await call(u.cookie, "POST", "/api/push/subscribe", dev.subscription);
  // Subscribing runs the promotion/achievement check in the background; let it finish
  // so it can't overwrite what the test sets up next.
  await new Promise((r) => setTimeout(r, 100));
  return { ...u, dev };
}
async function ring(userId: string, at: number, o: { pattern?: string; reaction?: string } = {}) {
  await env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, resolved_at, reaction) VALUES (?, ?, ?, 'rung', ?, ?, ?)")
    .bind(crypto.randomUUID(), userId, o.pattern ?? "loud", at, at, o.reaction ?? null)
    .run();
}

describe("promotion pushes", () => {
  it("maps scores to title levels", () => {
    expect([0, 9, 10, 29, 30, 54, 55, 79, 80, 94, 95, 99].map(levelFor)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  });

  it("records her first title silently, then pushes a promotion", async () => {
    const e = await elly("pr-elly");
    expect(await checkPromotion(env, e.id, DAY)).toBeNull(); // first evaluation: no push
    expect(pushes).toHaveLength(0);

    await ring(e.id, DAY - 60_000, { pattern: "obnoxious", reaction: "eggplant" });
    expect(await checkPromotion(env, e.id, DAY)).toBe("promoted");
    expect(await e.dev.decrypt(pushes[0])).toMatchObject({
      title: "MooMoo: promotion! 🎉",
      body: "You've been promoted to Cowbell Moo-narch 👑! Reign of Terror factor 55.",
    });
    // Same title again: no repeat push.
    expect(await checkPromotion(env, e.id, DAY)).toBeNull();
    expect(pushes).toHaveLength(1);
  });

  it("doesn't flap at a boundary, and demotes only by day", async () => {
    const e = await elly("pr-elly2");
    // One obnoxious 🍆 now = 55: Cowbell Moo-narch, set as her known level.
    await ring(e.id, DAY, { pattern: "obnoxious", reaction: "eggplant" });
    await env.DB.prepare("UPDATE users SET terror_level = 3 WHERE id = ?").bind(e.id).run();

    // A few hours of decay: just under 55, but not 3 below. No demotion.
    expect(await checkPromotion(env, e.id, DAY + 3 * 3600_000)).toBeNull();
    // Days later (about 18): clearly a demotion, but it's 3 a.m., so it waits.
    const weekLaterNight = NIGHT + 6 * 86_400_000;
    expect(await checkPromotion(env, e.id, weekLaterNight)).toBeNull();
    expect(pushes).toHaveLength(0);
    // Same week, by day: demoted.
    expect(await checkPromotion(env, e.id, DAY + 7 * 86_400_000)).toBe("demoted");
    expect(await e.dev.decrypt(pushes[0])).toMatchObject({ title: "MooMoo: demotion 📉", body: expect.stringMatching(/^Demoted to .+\. The herd has calmed down \(factor \d+\)\.$/) });
  });

  it("names the Saint when a demotion lands on exactly 0", async () => {
    const e = await elly("pr-elly-saint");
    // One unreacted loud ring (score 6) long ago, but she was last told she's an Udder Mischief-Maker.
    await ring(e.id, DAY - 30 * 86_400_000);
    await env.DB.prepare("UPDATE users SET terror_level = 1 WHERE id = ?").bind(e.id).run();
    expect(await checkPromotion(env, e.id, DAY)).toBe("demoted");
    expect(await e.dev.decrypt(pushes[0])).toMatchObject({ body: "Demoted to Saint Moo-ritz 😇. The herd has calmed down (factor 0)." });
  });

  it("is triggered by Jan's reaction, after the reaction push", async () => {
    const jan = await makeUser("pr-jan", "admin");
    const e = await elly("pr-elly3");
    const id = crypto.randomUUID();
    const at = Date.now() - 60_000;
    await env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, resolved_at) VALUES (?, ?, 'obnoxious', 'rung', ?, ?)")
      .bind(id, e.id, at, at)
      .run();
    await checkPromotion(env, e.id); // bring her title up to date with this ring…
    pushes = []; // …and only look at what Jan's reaction sets off

    await call(jan.cookie, "PUT", `/api/admin/rings/${id}/reaction`, { reaction: "eggplant" });
    for (let i = 0; i < 50 && pushes.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    const [first, second] = await Promise.all(pushes.map((p) => e.dev.decrypt(p)));
    expect(first.body).toBe("Jan reacted 🍆 to your obnoxious ring");
    expect(second.title).toBe("MooMoo: promotion! 🎉");
  });

  it("ignores Jan", async () => {
    const jan = await makeUser("pr-jan2", "admin");
    expect(await checkPromotion(env, jan.id, DAY)).toBeNull();
  });
});
