import type { Env } from "../env";
import { audit } from "./db";
import { pushToUser } from "./push";
import { TERROR_TITLES, reignOfTerror, titleFor, type TerrorRing } from "./terror";

/** Demotion only once the score is this far below the title's threshold (no flapping). */
const DEMOTION_MARGIN = 3;
const hourFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", hour: "2-digit", hourCycle: "h23" });
/** Decay-driven demotions wait for daytime; nobody needs a 3 a.m. "you calmed down". */
const isDaytime = (t: number) => {
  const h = Number(hourFmt.format(t));
  return h >= 9 && h < 21;
};

/** 0 (Moo-dest Grazer) … 5 (Udderly Unhinged) for a score. */
export function levelFor(score: number): number {
  const fromTop = TERROR_TITLES.findIndex(([min]) => score >= min);
  return TERROR_TITLES.length - 1 - fromTop;
}
const titleAt = (level: number) => TERROR_TITLES[TERROR_TITLES.length - 1 - level];

/**
 * Re-evaluates a friend's Reign of Terror title and pushes her a promotion or
 * demotion when it changed. Call after anything that moves her score, and
 * periodically (decay). Returns the change, if any.
 */
export async function checkPromotion(env: Env, userId: string, now = Date.now()): Promise<"promoted" | "demoted" | null> {
  const user = await env.DB.prepare("SELECT role, terror_level FROM users WHERE id = ?")
    .bind(userId)
    .first<{ role: string; terror_level: number | null }>();
  if (user?.role !== "friend") return null;

  const [{ results: rings }, { results: refusals }] = await Promise.all([
    env.DB.prepare("SELECT pattern, status, reason, requested_at, reaction, medley_id, loudness FROM rings WHERE user_id = ?").bind(userId).all<TerrorRing>(),
    env.DB.prepare("SELECT created_at FROM audit_log WHERE action = 'ring.refused' AND actor_id = ?").bind(userId).all<{ created_at: number }>(),
  ]);
  const { score } = reignOfTerror(rings, refusals.map((r) => r.created_at), now);
  let level = levelFor(score);
  const was = user.terror_level;

  // First evaluation: just remember it, no push.
  if (was === null) {
    await env.DB.prepare("UPDATE users SET terror_level = ? WHERE id = ?").bind(level, userId).run();
    return null;
  }
  // Hysteresis: only drop a title once clearly below it.
  if (level < was) level = Math.max(level, levelFor(score + DEMOTION_MARGIN));
  if (level === was) return null;
  if (level < was && !isDaytime(now)) return null; // try again later

  // Only one request wins a given change, even if several checks run at once.
  const claim = await env.DB.prepare("UPDATE users SET terror_level = ? WHERE id = ? AND terror_level = ?").bind(level, userId, was).run();
  if (claim.meta.changes !== 1) return null;

  // The title she sees: at exactly 0 that's the Saint, not the level's Grazer.
  const [, emoji, title] = level === levelFor(score) ? [0, titleFor(score).emoji, titleFor(score).title] : titleAt(level);
  const promoted = level > was;
  await Promise.all([
    audit(env, null, promoted ? "terror.promoted" : "terror.demoted", { user_id: userId, from: was, to: level, score }).run(),
    pushToUser(env, userId, {
      title: promoted ? "MooMoo: promotion! 🎉" : "MooMoo: demotion 📉",
      body: promoted
        ? `You've been promoted to ${title} ${emoji}! Reign of Terror factor ${score}.`
        : `Demoted to ${title} ${emoji}. The herd has calmed down (factor ${score}).`,
      tag: "terror-title",
      url: "/",
    }),
  ]);
  return promoted ? "promoted" : "demoted";
}

/** Hourly: catch demotions that happen quietly through decay. */
export async function checkAllPromotions(env: Env, now = Date.now()) {
  const { results } = await env.DB.prepare("SELECT id FROM users WHERE role = 'friend'").all<{ id: string }>();
  for (const { id } of results) await checkPromotion(env, id, now);
}
