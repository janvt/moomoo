import { Hono } from "hono";
import type { AppEnv } from "../env";
import { audit } from "../lib/db";
import { afterActivity } from "../lib/activity";
import { pushEnabled, pushToUser } from "../lib/push";
import { vapidKeys } from "../lib/webpush";

export const push = new Hono<AppEnv>();

// The Worker POSTs to whatever endpoint a browser registers, so only real push services are accepted.
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const B64URL = /^[A-Za-z0-9_-]+$/;

push.get("/key", async (c) => {
  if (!pushEnabled(c.env)) return c.json({ enabled: false });
  return c.json({ enabled: true, publicKey: (await vapidKeys(c.env.VAPID_PRIVATE_JWK)).publicKey });
});

push.post("/subscribe", async (c) => {
  const body = await c.req.json<{ endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }>().catch(() => ({}) as never);
  const { endpoint } = body;
  const p256dh = body.keys?.p256dh;
  const auth = body.keys?.auth;
  let url: URL | null = null;
  try {
    url = typeof endpoint === "string" && endpoint.length <= 1024 ? new URL(endpoint) : null;
  } catch {}
  if (!url || url.protocol !== "https:" || !PUSH_HOSTS.some((re) => re.test(url!.hostname))) {
    return c.json({ error: "bad_endpoint", message: "That isn't a push service this site supports." }, 400);
  }
  if (typeof p256dh !== "string" || !B64URL.test(p256dh) || p256dh.length < 86 || p256dh.length > 90 || typeof auth !== "string" || !B64URL.test(auth) || auth.length > 32) {
    return c.json({ error: "bad_keys", message: "Invalid subscription keys." }, 400);
  }
  const user = c.get("user");
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
    ).bind(url.href, user.id, p256dh, auth, Date.now()),
    audit(c.env, user.id, "push.subscribe", { host: url.hostname }),
  ]);
  c.executionCtx.waitUntil(afterActivity(c.env, user.id)); // 📲 Always On
  return c.json({ ok: true }, 201);
});

push.post("/unsubscribe", async (c) => {
  const { endpoint } = await c.req.json<{ endpoint?: unknown }>().catch(() => ({ endpoint: undefined }));
  if (typeof endpoint !== "string") return c.json({ error: "bad_endpoint" }, 400);
  const user = c.get("user");
  await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").bind(endpoint, user.id).run();
  return c.json({ ok: true });
});

/** Sends a test notification to all of the caller's devices. */
push.post("/test", async (c) => {
  const r = await pushToUser(c.env, c.get("user").id, { title: "MooMoo", body: "Notifications work. Moo! 🐄", tag: "test" });
  return c.json({ ok: true, ...r });
});
