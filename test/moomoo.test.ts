import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ringSignature } from "../src/lib/crypto";
import { cleanNote, requestRing } from "../src/lib/rings";
import { ORIGIN, call, haPush, makeUser } from "./helpers";

let haCalls: { url: string; body: any }[] = [];
let haStatus = 200;

beforeEach(async () => {
  haCalls = [];
  haStatus = 200;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === env.HA_WEBHOOK_URL) {
      haCalls.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: haStatus });
    }
    return realFetch(input, init);
  });
  // Each test starts with a quiet barn.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rings"),
    env.DB.prepare("UPDATE device_state SET sleep = NULL, home = NULL, muted = NULL, mute_reason = NULL, online = NULL, updated_at = NULL"),
  ]);
});
afterEach(() => vi.restoreAllMocks());

describe("auth", () => {
  it("tells the page which version is deployed, so installed apps can reload", async () => {
    const { cookie } = await makeUser("f-version");
    const me: any = await (await call(cookie, "GET", "/api/me")).json();
    expect(typeof me.version).toBe("string");
    expect(me.version.length).toBeGreaterThan(0);
  });

  it("rejects unauthenticated and cross-origin requests", async () => {
    const anon = await call("", "GET", "/api/me");
    expect(anon.status).toBe(401);
    const { cookie } = await makeUser("csrf-victim");
    const res = await call(cookie, "GET", "/api/me");
    expect(res.status).toBe(200);
    const cross = await SELF.fetch(`${ORIGIN}/api/ring`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ pattern: "quiet" }),
    });
    expect(cross.status).toBe(403);
    expect(haCalls).toHaveLength(0);
  });

  it("keeps friends out of the admin API", async () => {
    const { cookie } = await makeUser("nosy-friend");
    expect((await call(cookie, "GET", "/api/admin/overview")).status).toBe(403);
  });
});

describe("ringing", () => {
  it("sends HA the ring, signed with a fresh timestamp, plus who to show in the notification", async () => {
    const { cookie } = await makeUser("f-quiet");
    const res = await call(cookie, "POST", "/api/ring", { pattern: "loud" });
    expect(res.status).toBe(202);
    const { ring }: any = await res.json();
    expect(ring.status).toBe("pending");
    expect(haCalls).toHaveLength(1);
    const { pattern, ring_id, ts, sig, ...rest } = haCalls[0].body;
    expect(haCalls[0].url).toBe(env.HA_WEBHOOK_URL);
    expect({ pattern, ring_id, extra: rest }).toEqual({ pattern: "loud", ring_id: ring.id, extra: { from: "f-quiet", notify: true } });
    expect(Math.abs(Date.now() / 1000 - ts)).toBeLessThan(5);
    expect(sig).toBe(await ringSignature(env.HA_RING_SECRET, ts, "loud", ring.id));
  });

  it("never calls HA unsigned when HA_RING_SECRET is missing", async () => {
    const { id } = await makeUser("f-nosecret");
    const out = await requestRing({ ...env, HA_RING_SECRET: "" }, { id, name: "f-nosecret", role: "friend" }, "quiet");
    expect(out.ok && out.ring.status).toBe("failed");
    expect(haCalls).toHaveLength(0);
  });

  it("stores her note and passes it to HA for Jan's notification", async () => {
    const { cookie } = await makeUser("f-note");
    const res = await call(cookie, "POST", "/api/ring", { pattern: "loud", note: "  wake up,\n it's cake time 🎂  " });
    const { ring }: any = await res.json();
    expect(ring.note).toBe("wake up, it's cake time 🎂");
    expect(haCalls[0].body.note).toBe("wake up, it's cake time 🎂");
    const { rings }: any = await (await call(cookie, "GET", "/api/rings")).json();
    expect(rings[0].note).toBe("wake up, it's cake time 🎂");
  });

  it("cleans notes: drops control and direction characters, keeps emoji, caps the length", () => {
    expect(cleanNote("a\u0000b\u202Ec\u2028d")).toBe("a b c d");
    expect(cleanNote("🏳️‍🌈 👩‍❤️‍👨")).toBe("🏳️‍🌈 👩‍❤️‍👨");
    expect([...cleanNote("🐄".repeat(200))!]).toHaveLength(140);
    expect(cleanNote("   ")).toBeNull();
    expect(cleanNote(42)).toBeNull();
    expect(cleanNote(undefined)).toBeNull();
  });

  it("sends no note field when there's no note", async () => {
    const { cookie } = await makeUser("f-nonote");
    await call(cookie, "POST", "/api/ring", { pattern: "tinkle", note: "" });
    expect(haCalls[0].body).not.toHaveProperty("note");
  });

  it("rejects unknown patterns before they reach HA", async () => {
    const { cookie } = await makeUser("f-hacker");
    const res = await call(cookie, "POST", "/api/ring", { pattern: "test_quarter_turn" });
    expect(res.status).toBe(400);
    expect(haCalls).toHaveLength(0);
  });

  it("shows HA's message when it denies", async () => {
    const { cookie } = await makeUser("f-denied");
    const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "obnoxious" })).json();
    const push = await haPush({ type: "ring_result", ring_id: ring.id, status: "denied", message: "Jan is asleep." });
    expect(push.status).toBe(200);
    const after: any = await (await call(cookie, "GET", `/api/rings/${ring.id}`)).json();
    expect(after.ring).toMatchObject({ status: "denied", message: "Jan is asleep." });

    // A late or duplicate verdict doesn't overwrite the first one.
    await haPush({ type: "ring_result", ring_id: ring.id, status: "rung" });
    const again: any = await (await call(cookie, "GET", `/api/rings/${ring.id}`)).json();
    expect(again.ring.status).toBe("denied");
  });

  it("records how loud a ring was, only for rings that rang", async () => {
    const { cookie } = await makeUser("f-loud");
    const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "loud" })).json();
    // Not rung yet: nothing to measure.
    const early: any = await (await haPush({ type: "ring_loudness", ring_id: ring.id, loudness: 91.2 })).json();
    expect(early.applied).toBe(false);

    await haPush({ type: "ring_result", ring_id: ring.id, status: "rung" });
    const ok: any = await (await haPush({ type: "ring_loudness", ring_id: ring.id, loudness: 93.46 })).json();
    expect(ok.applied).toBe(true);
    const after: any = await (await call(cookie, "GET", `/api/rings/${ring.id}`)).json();
    expect(after.ring.loudness).toBe(93.5);

    // Garbage is refused.
    for (const loudness of ["loud", -5, 500, null]) {
      expect((await haPush({ type: "ring_loudness", ring_id: ring.id, loudness })).status).toBe(400);
    }
  });

  it("sends her tap rhythm to HA as signed swings, and keeps the taps", async () => {
    const { cookie } = await makeUser("f-rhythm");
    const taps = [
      { t: 5000, d: 50 },
      { t: 6000, d: 600 },
    ];
    const res = await call(cookie, "POST", "/api/ring/rhythm", { taps, note: "boom" });
    expect(res.status).toBe(202);
    const { ring }: any = await res.json();
    expect(ring).toMatchObject({ pattern: "rhythm", status: "pending", note: "boom" });
    expect(JSON.parse(ring.rhythm)).toEqual([
      { t: 0, d: 50 },
      { t: 1000, d: 600 },
    ]);
    const { pattern, ts, sig } = haCalls[0].body;
    expect(pattern).toMatch(/^rhythm:35-\d+,80-0$/);
    expect(sig).toBe(await ringSignature(env.HA_RING_SECRET, ts, pattern, ring.id));
  });

  it("refuses rhythms that aren't one, before they reach HA", async () => {
    const { cookie } = await makeUser("f-rhythm-bad");
    for (const taps of [undefined, [], [{ t: 0, d: 10 }], [{ t: 0, d: 10 }, { t: 20_000, d: 10 }]]) {
      const res = await call(cookie, "POST", "/api/ring/rhythm", { taps });
      expect(res.status).toBe(400);
    }
    expect(haCalls).toHaveLength(0);
  });

  it("queues a rhythm for the wake-up medley like any ring", async () => {
    const { cookie } = await makeUser("f-rhythm-asleep");
    const { ring }: any = await (await call(cookie, "POST", "/api/ring/rhythm", { taps: [{ t: 0, d: 50 }, { t: 400, d: 50 }] })).json();
    await haPush({ type: "ring_result", ring_id: ring.id, status: "denied", reason: "asleep", message: "Jan is asleep." });
    const after: any = await (await call(cookie, "GET", `/api/rings/${ring.id}`)).json();
    expect(after.ring).toMatchObject({ status: "denied", queued: 1, message: "Jan is asleep. Queued for when Jan wakes up ⏰" });
  });

  it("marks the ring failed when the webhook call fails", async () => {
    const { cookie } = await makeUser("f-fail");
    haStatus = 500;
    const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "loud" })).json();
    expect(ring.status).toBe("failed");
  });

  it("enforces the global cooldown", async () => {
    const a = await makeUser("f-cool-a");
    const b = await makeUser("f-cool-b");
    const { ring }: any = await (await call(a.cookie, "POST", "/api/ring", { pattern: "quiet" })).json();
    await haPush({ type: "ring_result", ring_id: ring.id, status: "rung" });
    const res = await call(b.cookie, "POST", "/api/ring", { pattern: "quiet" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });

  it("refuses while HA reports the bell offline", async () => {
    await haPush({ type: "state", sleep: false, online: false });
    const { cookie } = await makeUser("f-offline");
    expect((await call(cookie, "POST", "/api/ring", { pattern: "quiet" })).status).toBe(503);
  });

  it("marks unanswered rings lost", async () => {
    const { cookie } = await makeUser("f-lost");
    const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "loud" })).json();
    await env.DB.prepare("UPDATE rings SET requested_at = requested_at - 600000 WHERE id = ?").bind(ring.id).run();
    const after: any = await (await call(cookie, "GET", `/api/rings/${ring.id}`)).json();
    expect(after.ring.status).toBe("lost");
  });

  it("enforces the hourly limit per friend", async () => {
    await env.DB.prepare("UPDATE settings SET value = '0' WHERE key = 'cooldown_seconds'").run();
    await env.DB.prepare("UPDATE settings SET value = '2' WHERE key = 'hourly_limit'").run();
    const { cookie } = await makeUser("f-hourly");
    for (let i = 0; i < 2; i++) {
      const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "quiet" })).json();
      await haPush({ type: "ring_result", ring_id: ring.id, status: "rung" });
    }
    expect((await call(cookie, "POST", "/api/ring", { pattern: "quiet" })).status).toBe(429);
    await env.DB.prepare("UPDATE settings SET value = '10' WHERE key = 'cooldown_seconds'").run();
    await env.DB.prepare("UPDATE settings SET value = '12' WHERE key = 'hourly_limit'").run();
  });
});

describe("ring history", () => {
  it("clamps the limit to 1..200, whatever the query says", async () => {
    const { id, cookie } = await makeUser("f-history");
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: 250 }, (_, i) =>
        env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at) VALUES (?, ?, 'tinkle', 'rung', ?)").bind(
          crypto.randomUUID(),
          id,
          now - i * 1000,
        ),
      ),
    );
    const count = async (q: string) => ((await (await call(cookie, "GET", `/api/rings${q}`)).json()) as any).rings.length;
    expect(await count("?limit=-1")).toBe(1);
    expect(await count("?limit=0")).toBe(1);
    expect(await count("?limit=2.9")).toBe(2);
    expect(await count("?limit=1e9")).toBe(200);
    expect(await count("?limit=abc")).toBe(50);
    expect(await count("")).toBe(50);
    expect(await count("?limit=10")).toBe(10);
  });
});

describe("HA ingest", () => {
  it("stores whether Jan is home, keeping the last value when HA doesn't know", async () => {
    const { cookie } = await makeUser("f-home");
    await haPush({ type: "state", sleep: false, online: true, home: true });
    expect(((await (await call(cookie, "GET", "/api/me")).json()) as any).state.home).toBe(true);
    await haPush({ type: "state", sleep: false, online: true, home: false });
    expect(((await (await call(cookie, "GET", "/api/me")).json()) as any).state.home).toBe(false);
    await haPush({ type: "state", sleep: true, online: true, home: null });
    const me: any = await (await call(cookie, "GET", "/api/me")).json();
    expect(me.state).toMatchObject({ home: false, sleep: true });
  });

  it("stores HA's mute", async () => {
    const { cookie } = await makeUser("f-mute");
    await haPush({ type: "state", sleep: false, online: true, muted: true });
    expect(((await (await call(cookie, "GET", "/api/me")).json()) as any).state.muted).toBe(true);
    await haPush({ type: "state", sleep: false, online: true, muted: false });
    expect(((await (await call(cookie, "GET", "/api/me")).json()) as any).state.muted).toBe(false);
  });

  it("shows HA's mute reason only while muted", async () => {
    const { cookie } = await makeUser("f-mute-reason");
    const state = async () => ((await (await call(cookie, "GET", "/api/me")).json()) as any).state;
    await haPush({ type: "state", sleep: false, online: true, muted: true, mute_reason: "  Zoom call\u202E until 3  " });
    expect(await state()).toMatchObject({ muted: true, mute_reason: "Zoom call until 3" });
    // Pushes without the field keep it.
    await haPush({ type: "state", sleep: false, online: true });
    expect((await state()).mute_reason).toBe("Zoom call until 3");
    await haPush({ type: "state", sleep: false, online: true, muted: false });
    expect((await state()).mute_reason).toBeNull();
    // Empty text clears it.
    await haPush({ type: "state", sleep: false, online: true, muted: true, mute_reason: "" });
    expect((await state()).mute_reason).toBeNull();
  });

  it("stores pushed state", async () => {
    const res = await haPush({ type: "state", sleep: true, online: true });
    expect(res.status).toBe(200);
    const { cookie } = await makeUser("f-state");
    const me: any = await (await call(cookie, "GET", "/api/me")).json();
    expect(me.state).toMatchObject({ sleep: true, online: true, stale: false, last_ring: null });
  });

  it("derives the last ring from rings HA confirmed", async () => {
    const { cookie } = await makeUser("f-last");
    const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "tinkle" })).json();
    expect(((await (await call(cookie, "GET", "/api/me")).json()) as any).state.last_ring).toBeNull();
    await haPush({ type: "ring_result", ring_id: ring.id, status: "rung" });
    const me: any = await (await call(cookie, "GET", "/api/me")).json();
    expect(me.state.last_ring).toMatchObject({ pattern: "tinkle" });
    expect(Date.parse(me.state.last_ring.at)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("rejects bad signatures, stale timestamps and replays", async () => {
    expect((await haPush({ type: "state", sleep: true }, { secret: "wrong" })).status).toBe(401);
    expect((await haPush({ type: "state", sleep: true }, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    const ts = Math.floor(Date.now() / 1000) - 1;
    expect((await haPush({ type: "state", sleep: false }, { ts })).status).toBe(200);
    expect((await haPush({ type: "state", sleep: false }, { ts })).status).toBe(409);
  });
});

describe("HA status", () => {
  const status = async (cookie: string) => ((await (await call(cookie, "GET", "/api/me")).json()) as any).ha;

  it("is unknown until HA has pushed anything", async () => {
    const { cookie } = await makeUser("f-ha-unknown");
    expect((await status(cookie)).status).toBe("unknown");
  });

  it("is ok after a push, stale once HA goes quiet", async () => {
    const { cookie } = await makeUser("f-ha-stale");
    await haPush({ type: "state", sleep: false, online: true });
    expect(await status(cookie)).toMatchObject({ status: "ok" });
    await env.DB.prepare("UPDATE device_state SET updated_at = updated_at - 3600000").run();
    expect((await status(cookie)).status).toBe("stale");
  });

  it("flags a failing webhook until a ring gets through again", async () => {
    const { cookie } = await makeUser("f-ha-webhook");
    await haPush({ type: "state", sleep: false, online: true });
    haStatus = 500;
    await call(cookie, "POST", "/api/ring", { pattern: "quiet" });
    expect((await status(cookie)).status).toBe("webhook_failing");

    haStatus = 200;
    const { ring }: any = await (await call(cookie, "POST", "/api/ring", { pattern: "quiet" })).json();
    await haPush({ type: "ring_result", ring_id: ring.id, status: "rung" });
    expect((await status(cookie)).status).toBe("ok");
  });
});
