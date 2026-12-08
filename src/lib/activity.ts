import type { Env } from "../env";
import { checkPromotion } from "./promotions";
import { evaluateAchievements } from "./trophies";

/**
 * Run after anything that changes a friend's history: her title first (so a
 * fresh promotion counts towards achievements), then the Viehschau.
 */
export async function afterActivity(env: Env, userId: string, now = Date.now()): Promise<string[]> {
  await checkPromotion(env, userId, now);
  return evaluateAchievements(env, userId, now);
}

/** Hourly: decay demotions and anything time-based. */
export async function afterActivityAll(env: Env, now = Date.now()) {
  const { results } = await env.DB.prepare("SELECT id FROM users WHERE role = 'friend'").all<{ id: string }>();
  for (const { id } of results) await afterActivity(env, id, now);
}
