import { PATTERNS, REACTIONS, type Env, type Pattern, type Reaction } from "../env";
import { sendPush, vapidKeys, type PushSubscriptionKeys } from "./webpush";

/** True when VAPID is configured; without it push is simply off. */
export const pushEnabled = (env: Env) => Boolean(env.VAPID_PRIVATE_JWK && env.VAPID_SUBJECT);

/** Pushes a notification to every device of one user. Dead subscriptions are removed. */
export async function pushToUser(env: Env, userId: string, payload: { title: string; body: string; tag?: string; url?: string }) {
  if (!pushEnabled(env)) return { sent: 0, removed: 0 };
  const { results } = await env.DB.prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?")
    .bind(userId)
    .all<PushSubscriptionKeys>();
  if (!results.length) return { sent: 0, removed: 0 };
  const keys = await vapidKeys(env.VAPID_PRIVATE_JWK);
  const vapid = { ...keys, subject: env.VAPID_SUBJECT };
  let sent = 0;
  let removed = 0;
  for (const sub of results) {
    try {
      const r = await sendPush(sub, payload, vapid, { topic: payload.tag?.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) });
      if (r.ok) {
        sent++;
        await env.DB.prepare("UPDATE push_subscriptions SET last_sent_at = ? WHERE endpoint = ?").bind(Date.now(), sub.endpoint).run();
      } else if (r.gone) {
        removed++;
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(sub.endpoint).run();
      } else {
        console.warn("push failed", { status: r.status, host: new URL(sub.endpoint).host });
      }
    } catch (e) {
      console.warn("push error", (e as Error).message);
    }
  }
  return { sent, removed };
}

/** "Jan reacted 🔥 to your obnoxious ring: “comment”", to the friend who rang. */
export async function notifyReaction(env: Env, ringId: string, reaction: Reaction) {
  const ring = await env.DB.prepare("SELECT user_id, pattern, reaction_text FROM rings WHERE id = ?")
    .bind(ringId)
    .first<{ user_id: string; pattern: string; reaction_text: string | null }>();
  if (!ring) return;
  const label = PATTERNS[ring.pattern as Pattern]?.label.toLowerCase() ?? ring.pattern;
  await pushToUser(env, ring.user_id, {
    title: "MooMoo",
    body: `Jan reacted ${REACTIONS[reaction]} to your ${label} ring${ring.reaction_text ? `: “${ring.reaction_text}”` : ""}`,
    tag: `reaction-${ringId}`,
    url: "/",
  });
}
