import type { Env } from "../env";
import { ACHIEVEMENTS, type AchRing, type AchievementContext } from "./achievements";
import { audit } from "./db";
import { levelFor } from "./promotions";
import { pushToUser } from "./push";
import { reignOfTerror } from "./terror";

/** Everything the achievement predicates look at, for one friend. */
export async function achievementContext(env: Env, userId: string, now = Date.now()): Promise<AchievementContext> {
  const [{ results: rings }, { results: refusals }, { results: events }, user, devices, jan] = await Promise.all([
    env.DB.prepare(
      "SELECT pattern, status, reason, requested_at, resolved_at, reaction, reacted_at, note, medley_id, loudness, rhythm FROM rings WHERE user_id = ? ORDER BY requested_at",
    )
      .bind(userId)
      .all<AchRing>(),
    env.DB.prepare("SELECT created_at FROM audit_log WHERE action = 'ring.refused' AND actor_id = ?").bind(userId).all<{ created_at: number }>(),
    env.DB.prepare(
      `SELECT action, created_at, json_extract(detail, '$.to') AS to_level FROM audit_log
       WHERE action IN ('terror.promoted', 'terror.demoted') AND json_extract(detail, '$.user_id') = ? ORDER BY id`,
    )
      .bind(userId)
      .all<{ action: string; created_at: number; to_level: number }>(),
    env.DB.prepare("SELECT terror_level FROM users WHERE id = ?").bind(userId).first<{ terror_level: number | null }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(userId).first<{ n: number }>(),
    env.DB.prepare("SELECT MAX(r.loudness) AS db FROM rings r JOIN users u ON u.id = r.user_id WHERE u.role = 'admin' AND r.status = 'rung'").first<{ db: number | null }>(),
  ]);
  const refusedAt = refusals.map((r) => r.created_at);
  const terrorScore = reignOfTerror(rings, refusedAt, now).score;
  return {
    now,
    rings,
    refusals: refusedAt,
    terrorScore,
    terrorEvents: events.map((e) => ({ kind: e.action === "terror.promoted" ? "promoted" : "demoted", to: e.to_level, at: e.created_at })),
    terrorLevel: Math.max(levelFor(terrorScore), user?.terror_level ?? 0),
    pushDevices: devices?.n ?? 0,
    janLoudest: jan?.db ?? null,
  };
}

/** Unlocks whatever she has newly earned and pushes about it. Returns the new ids. */
export async function evaluateAchievements(env: Env, userId: string, now = Date.now()): Promise<string[]> {
  const role = await env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(userId).first<{ role: string }>();
  if (role?.role !== "friend") return [];
  const [ctx, { results: have }] = await Promise.all([
    achievementContext(env, userId, now),
    env.DB.prepare("SELECT achievement_id FROM user_achievements WHERE user_id = ?").bind(userId).all<{ achievement_id: string }>(),
  ]);
  const owned = new Set(have.map((h) => h.achievement_id));
  const earned = ACHIEVEMENTS.filter((a) => !owned.has(a.id) && a.check(ctx));
  if (!earned.length) return [];

  // INSERT OR IGNORE: if two checks race, each achievement is only announced once.
  const results = await env.DB.batch(
    earned.map((a) =>
      env.DB.prepare("INSERT OR IGNORE INTO user_achievements (user_id, achievement_id, unlocked_at) VALUES (?, ?, ?)").bind(userId, a.id, now),
    ),
  );
  const fresh = earned.filter((_, i) => results[i].meta.changes === 1);
  if (!fresh.length) return [];

  await audit(env, null, "achievements.unlocked", { user_id: userId, ids: fresh.map((a) => a.id) }).run();
  if (fresh.length <= 2) {
    for (const a of fresh) {
      await pushToUser(env, userId, { title: "🎀 New rosette at the Viehschau!", body: `${a.name} ${a.emoji}: ${a.description}`, tag: `achievement-${a.id}`, url: "/" });
    }
  } else {
    // Several at once (e.g. the first run over her history): one push, not a flood.
    const names = fresh.slice(0, 4).map((a) => `${a.name} ${a.emoji}`);
    const more = fresh.length > 4 ? ` and ${fresh.length - 4} more` : "";
    await pushToUser(env, userId, { title: `🎀 ${fresh.length} rosettes at the Viehschau!`, body: `${names.join(", ")}${more}.`, tag: "achievements", url: "/" });
  }
  return fresh.map((a) => a.id);
}

/** The Viehschau as she sees it: secrets stay "???" until unlocked (unless `reveal`, for Jan). */
export async function trophyBarn(env: Env, userId: string, now = Date.now(), reveal = false) {
  const [ctx, { results: have }] = await Promise.all([
    achievementContext(env, userId, now),
    env.DB.prepare("SELECT achievement_id, unlocked_at FROM user_achievements WHERE user_id = ?").bind(userId).all<{ achievement_id: string; unlocked_at: number }>(),
  ]);
  const unlockedAt = new Map(have.map((h) => [h.achievement_id, h.unlocked_at]));
  const achievements = ACHIEVEMENTS.map((a) => {
    const at = unlockedAt.get(a.id) ?? null;
    const hidden = a.secret && !at && !reveal;
    return {
      id: a.id,
      tier: a.tier,
      secret: Boolean(a.secret),
      emoji: hidden ? "❓" : a.emoji,
      name: hidden ? "???" : a.name,
      description: hidden ? "A secret. Keep mooing." : a.description,
      unlocked_at: at,
      progress: !at && a.progress ? a.progress(ctx) : null,
    };
  });
  return { achievements, unlocked: unlockedAt.size, total: ACHIEVEMENTS.length };
}
