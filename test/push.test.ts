import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64urlDecode, b64urlEncode } from "../src/lib/webpush";
import { call, haPush, makeUser } from "./helpers";

const enc = new TextEncoder();
const concat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) (out.set(x, i), (i += x.length));
  return out;
};
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** A fake browser: device key pair + auth secret, and the decryption a phone does (RFC 8291). */
async function fakeDevice(endpoint = `https://web.push.apple.com/QF${crypto.randomUUID()}`) {
  const keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    subscription: { endpoint, keys: { p256dh: b64urlEncode(pub), auth: b64urlEncode(auth) } },
    async decrypt(body: Uint8Array) {
      const salt = body.slice(0, 16);
      const idlen = body[20];
      const asPub = body.slice(21, 21 + idlen);
      const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const ecdh = { name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
      const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, keys.privateKey, 256));
      const ikm = await hkdf(auth, shared, concat(enc.encode("WebPush: info\0"), pub, asPub), 32);
      const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
      const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
      const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, body.slice(21 + idlen)));
      return JSON.parse(new TextDecoder().decode(plain.slice(0, plain.lastIndexOf(2))));
    },
  };
}

let pushes: { url: string; headers: Headers; body: Uint8Array }[] = [];
let pushStatus = 201;
beforeEach(() => {
  pushes = [];
  pushStatus = 201;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://web.push.apple.com/")) {
      pushes.push({ url, headers: new Headers(init?.headers), body: new Uint8Array(init?.body as ArrayBuffer) });
      return new Response(null, { status: pushStatus });
    }
    if (url === env.HA_WEBHOOK_URL) return new Response(null, { status: 200 });
    return realFetch(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());

/** Pushes are sent in waitUntil, after the response; give them a moment. */
async function waitForPushes(n: number) {
  for (let i = 0; i < 50 && pushes.length < n; i++) await new Promise((r) => setTimeout(r, 20));
}

async function rungRing(userId: string, pattern = "loud") {
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO rings (id, user_id, pattern, status, requested_at, resolved_at) VALUES (?, ?, ?, 'rung', ?, ?)")
    .bind(id, userId, pattern, Date.now(), Date.now())
    .run();
  return id;
}

describe("web push", () => {
  it("publishes the VAPID public key", async () => {
    const { cookie } = await makeUser("p-key");
    const r: any = await (await call(cookie, "GET", "/api/push/key")).json();
    expect(r.enabled).toBe(true);
    expect(b64urlDecode(r.publicKey)).toHaveLength(65);
  });

  it("only accepts subscriptions to real push services", async () => {
    const { cookie } = await makeUser("p-sub");
    const dev = await fakeDevice();
    expect((await call(cookie, "POST", "/api/push/subscribe", dev.subscription)).status).toBe(201);
    const evil = await fakeDevice("https://attacker.example/push");
    expect((await call(cookie, "POST", "/api/push/subscribe", evil.subscription)).status).toBe(400);
    const http = await fakeDevice("http://web.push.apple.com/x");
    expect((await call(cookie, "POST", "/api/push/subscribe", http.subscription)).status).toBe(400);
    expect((await call(cookie, "POST", "/api/push/subscribe", { ...dev.subscription, keys: { p256dh: "x", auth: "y" } })).status).toBe(400);
  });

  it("tells her when Jan reacts, encrypted so only her device can read it", async () => {
    const jan = await makeUser("p-jan", "admin");
    const elly = await makeUser("p-elly");
    const dev = await fakeDevice();
    await call(elly.cookie, "POST", "/api/push/subscribe", dev.subscription);
    const ring = await rungRing(elly.id, "obnoxious");

    await call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, { reaction: "fire" });
    await waitForPushes(1);
    expect(pushes).toHaveLength(1);
    const p = pushes[0];
    expect(p.url).toBe(dev.subscription.endpoint);
    expect(p.headers.get("content-encoding")).toBe("aes128gcm");
    expect(p.headers.get("authorization")).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
    expect(await dev.decrypt(p.body)).toMatchObject({ title: "MooMoo", body: "Jan reacted 🔥 to your obnoxious ring" });
  });

  it("also pushes for reactions tapped on Jan's HA notification", async () => {
    await makeUser("p-jan2", "admin");
    const elly = await makeUser("p-elly2");
    const dev = await fakeDevice();
    await call(elly.cookie, "POST", "/api/push/subscribe", dev.subscription);
    const ring = await rungRing(elly.id, "tinkle");
    await haPush({ type: "reaction", ring_id: ring, reaction: "heart" });
    await waitForPushes(1);
    expect(await dev.decrypt(pushes[0].body)).toMatchObject({ body: "Jan reacted ❤️ to your tinkle ring" });
  });

  it("sends nothing when a reaction is cleared", async () => {
    const jan = await makeUser("p-jan3", "admin");
    const elly = await makeUser("p-elly3");
    await call(elly.cookie, "POST", "/api/push/subscribe", (await fakeDevice()).subscription);
    const ring = await rungRing(elly.id);
    await call(jan.cookie, "PUT", `/api/admin/rings/${ring}/reaction`, { reaction: null });
    await waitForPushes(1);
    expect(pushes).toHaveLength(0);
  });

  it("forgets devices the push service says are gone", async () => {
    const elly = await makeUser("p-elly4");
    const dev = await fakeDevice();
    await call(elly.cookie, "POST", "/api/push/subscribe", dev.subscription);
    pushStatus = 410;
    const r: any = await (await call(elly.cookie, "POST", "/api/push/test")).json();
    expect(r).toMatchObject({ sent: 0, removed: 1 });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(elly.id).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("unsubscribes only your own device, and lockout removes all of them", async () => {
    const jan = await makeUser("p-jan5", "admin");
    const elly = await makeUser("p-elly5");
    const other = await makeUser("p-other5");
    const dev = await fakeDevice();
    await call(elly.cookie, "POST", "/api/push/subscribe", dev.subscription);
    await call(other.cookie, "POST", "/api/push/unsubscribe", { endpoint: dev.subscription.endpoint });
    const count = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(elly.id).first<{ n: number }>())!.n;
    expect(await count()).toBe(1);
    await call(jan.cookie, "POST", `/api/admin/users/${elly.id}/lockout`);
    expect(await count()).toBe(0);
  });
});
