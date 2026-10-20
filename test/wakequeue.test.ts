import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ringSignature } from "../src/lib/crypto";
import { maybePlayWakeQueue } from "../src/lib/wakequeue";
import { call, haPush, makeUser } from "./helpers";

let haCalls: any[] = [];
/** Topics of the pushes sent (medley-…, terror-title, …). */
let pushes: string[] = [];
beforeEach(async () => {
  haCalls = [];
  pushes = [];
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === env.HA_WEBHOOK_URL) {
      haCalls.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    }
    // Achievement pushes (tagged "achievement…") have their own tests; don't count them here.
    if (url.startsWith("https://web.push.apple.com/") && (new Headers(init?.headers).get("topic") ?? "").startsWith("achievement")) {
      return new Response(null, { status: 201 });
    }
    if (url.startsWith("https://web.push.apple.com/")) {
      pushes.push(new Headers(init?.headers).get("topic") ?? "");
      return new Response(null, { status: 201 });
    }
    return realFetch(input, init);
  });
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rings"),
    env.DB.prepare("UPDATE settings SET value = '0' WHERE key = 'cooldown_seconds'"),
    env.DB.prepare("UPDATE settings SET value = '10' WHERE key = 'wake_queue_max'"),
    // Asleep, online, fresh.
    env.DB.prepare("UPDATE device_state SET sleep = 1, online = 1, home = 1, updated_at = ?").bind(Date.now()),
  ]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.prepare("UPDATE settings SET value = '10' WHERE key = 'cooldown_seconds'").run();
});

/** A ring she sends while Jan sleeps, denied by HA with reason asleep. */
async function ringWhileAsleep(cookie: string, pattern: string) {
  const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern })).json();
  await haPush({ type: "ring_result", ring_id: ring.id, status: "denied", reason: "asleep", message: "Jan is asleep." });
  return ring.id as string;
}
const row = (id: string) => env.DB.prepare("SELECT * FROM rings WHERE id = ?").bind(id).first<any>();
const settle = () => new Promise((r) => setTimeout(r, 150)); // waitUntil work after the response

describe("wake-up medley", () => {
  it("queues rings denied because Jan is asleep, up to the cap", async () => {
    await env.DB.prepare("UPDATE settings SET value = '2' WHERE key = 'wake_queue_max'").run();
    const { cookie } = await makeUser("w-cap");
    const ids = [await ringWhileAsleep(cookie, "loud"), await ringWhileAsleep(cookie, "tinkle"), await ringWhileAsleep(cookie, "quiet")];
    const rows = await Promise.all(ids.map(row));
    expect(rows.map((r) => r.queued)).toEqual([1, 1, null]);
    expect(rows[0].message).toBe("Jan is asleep. Queued for when Jan wakes up ⏰");
  });

  it("plays the queue as one signed medley when Jan wakes up", async () => {
    const { cookie } = await makeUser("w-wake");
    const a = await ringWhileAsleep(cookie, "loud");
    const b = await ringWhileAsleep(cookie, "obnoxious");
    haCalls = [];

    await haPush({ type: "state", sleep: false, online: true });
    await settle();
    expect(haCalls).toHaveLength(1);
    const m = haCalls[0];
    expect(m.pattern).toBe("medley:loud;obnoxious");
    expect(m.sig).toBe(await ringSignature(env.HA_RING_SECRET, m.ts, m.pattern, m.ring_id));
    expect((await row(a)).medley_id).toBe(m.ring_id);

    // Only one medley in flight, however often it's triggered.
    await maybePlayWakeQueue(env);
    expect(haCalls).toHaveLength(1);
    expect(b).toBeTruthy();
  });

  it("marks each ring rung as HA plays it, and tells her", async () => {
    const elly = await makeUser("w-elly");
    await call(elly.cookie, "POST", "/api/push/subscribe", {
      endpoint: `https://web.push.apple.com/${crypto.randomUUID()}`,
      // A valid P-256 point is needed for encryption; any real device key works.
      keys: await (async () => {
        const k = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
        const raw = new Uint8Array((await crypto.subtle.exportKey("raw", k.publicKey)) as ArrayBuffer);
        const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        return { p256dh: b64(raw), auth: b64(crypto.getRandomValues(new Uint8Array(16))) };
      })(),
    });
    const a = await ringWhileAsleep(elly.cookie, "tinkle");
    const b = await ringWhileAsleep(elly.cookie, "loud");
    await haPush({ type: "state", sleep: false, online: true });
    await settle();
    const medleyId = haCalls.at(-1).ring_id;

    // HA confirms the medley started: nothing is rung yet.
    await haPush({ type: "ring_result", ring_id: medleyId, status: "rung" });
    expect((await row(a)).status).toBe("denied");

    await haPush({ type: "medley_progress", medley_id: medleyId, index: 0 });
    expect(await row(a)).toMatchObject({ status: "rung", queued: null, message: "Played in the wake-up medley ⏰", reason: "asleep" });
    expect((await row(b)).status).toBe("denied");
    // The second one comes with the bell's measured loudness.
    await haPush({ type: "medley_progress", medley_id: medleyId, index: 1, loudness: 95.24 });
    expect(await row(b)).toMatchObject({ status: "rung", loudness: 95.2 });
    expect((await row(a)).loudness).toBeNull();
    // One push per played ring…
    expect(pushes.filter((t) => t.startsWith("medley"))).toHaveLength(2);
    // …and her title climbed with it (the ambush points lift her to Cattle-ist of Chaos).
    expect(pushes.filter((t) => t === "terror-title").length).toBeGreaterThan(0);

    // The tries still count as tries while Jan slept.
    const stats: any = await (await call(elly.cookie, "GET", "/api/stats")).json();
    expect(stats).toMatchObject({ tried_while_asleep: 2, total_rung: 2, loudest: { loudness: 95.2, pattern: "loud" }, quietest: { loudness: 95.2, pattern: "loud" } });
  });

  it("fails the queued rings when HA denies the medley", async () => {
    const { cookie } = await makeUser("w-denied");
    const a = await ringWhileAsleep(cookie, "quiet");
    const b = await ringWhileAsleep(cookie, "loud");
    await haPush({ type: "state", sleep: false, online: true });
    await settle();
    const medleyId = haCalls.at(-1).ring_id;
    await haPush({ type: "ring_result", ring_id: medleyId, status: "denied", reason: "muted", message: "MooMoo is on mute 🔇" });
    for (const id of [a, b]) {
      expect(await row(id)).toMatchObject({ status: "failed", queued: null, medley_id: null, message: "Wake-up medley denied: MooMoo is on mute 🔇" });
    }
    // Nothing left to replay.
    haCalls = [];
    expect(await maybePlayWakeQueue(env)).toBeNull();
    expect(haCalls).toHaveLength(0);
  });

  it("waits while Jan sleeps or the bell is offline", async () => {
    const { cookie } = await makeUser("w-wait");
    await ringWhileAsleep(cookie, "loud");
    haCalls = [];
    expect(await maybePlayWakeQueue(env)).toBeNull();
    await env.DB.prepare("UPDATE device_state SET sleep = 0, online = 0").run();
    expect(await maybePlayWakeQueue(env)).toBeNull();
    expect(haCalls).toHaveLength(0);
  });

  it("queues rings while Jan is out and plays them when he gets home, rhythms included", async () => {
    await env.DB.prepare("UPDATE device_state SET sleep = 0, home = 0").run();
    const { cookie } = await makeUser("w-away");
    const { ring: loud }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "loud" })).json();
    await haPush({ type: "ring_result", ring_id: loud.id, status: "denied", reason: "away", message: "Jan's out. The cow is guarding an empty barn." });
    const { ring: beat }: any = await (await call(cookie, "POST", "/api/ring/rhythm", { taps: [{ t: 0, d: 50 }, { t: 1000, d: 600 }] })).json();
    await haPush({ type: "ring_result", ring_id: beat.id, status: "denied", reason: "away", message: "Jan's out." });
    expect(await row(loud.id)).toMatchObject({ queued: 1, message: "Jan's out. The cow is guarding an empty barn. Queued for when Jan gets home 🏠" });
    expect((await row(beat.id)).queued).toBe(1);

    // Still out: nothing plays.
    haCalls = [];
    expect(await maybePlayWakeQueue(env)).toBeNull();

    // Home: one medley with the profile and the compiled rhythm, ";"-separated.
    await haPush({ type: "state", sleep: false, home: true, online: true });
    await settle();
    expect(haCalls).toHaveLength(1);
    const m = haCalls[0];
    expect(m.pattern).toMatch(/^medley:loud;rhythm:35-\d+,80-0$/);
    expect(m.sig).toBe(await ringSignature(env.HA_RING_SECRET, m.ts, m.pattern, m.ring_id));

    await haPush({ type: "ring_result", ring_id: m.ring_id, status: "rung" });
    await haPush({ type: "medley_progress", medley_id: m.ring_id, index: 1 });
    expect(await row(beat.id)).toMatchObject({ status: "rung", message: "Played when Jan got home 🏠" });
  });

  it("does nothing when the queue is switched off", async () => {
    await env.DB.prepare("UPDATE settings SET value = '0' WHERE key = 'wake_queue_max'").run();
    const { cookie } = await makeUser("w-off");
    const a = await ringWhileAsleep(cookie, "loud");
    expect((await row(a)).queued).toBeNull();
  });
});
