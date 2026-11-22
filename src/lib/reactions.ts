import type { Env, Reaction } from "../env";
import { audit } from "./db";

export type ReactionResult = { ok: true; ownerId: string } | { ok: false; status: 400 | 404; error: string; message: string };

/**
 * Sets (or with null, clears) Jan's reaction on a ring. Only rings sent by a
 * friend that actually rang can get one. Used by the Barn office and by HA's notification actions.
 * `text` is the optional comment with it: a string sets it, null removes it,
 * undefined keeps whatever is there. Clearing the reaction always clears the text.
 */
export async function setReaction(
  env: Env,
  ringId: string,
  reaction: Reaction | null,
  actorId: string | null,
  text?: string | null,
): Promise<ReactionResult> {
  const ring = await env.DB.prepare("SELECT r.id, r.user_id, r.status, u.role FROM rings r JOIN users u ON u.id = r.user_id WHERE r.id = ?")
    .bind(ringId)
    .first<{ id: string; user_id: string; status: string; role: string }>();
  if (!ring) return { ok: false, status: 404, error: "not_found", message: "No such ring." };
  if (ring.role !== "friend") return { ok: false, status: 400, error: "not_a_friend_ring", message: "Only friends' rings get reactions." };
  if (ring.status !== "rung") return { ok: false, status: 400, error: "not_rung", message: "Only rings that rang get reactions." };
  await env.DB.batch([
    reaction && text === undefined
      ? env.DB.prepare("UPDATE rings SET reaction = ?, reacted_at = ? WHERE id = ?").bind(reaction, Date.now(), ringId)
      : env.DB.prepare("UPDATE rings SET reaction = ?, reacted_at = ?, reaction_text = ? WHERE id = ?").bind(
          reaction,
          reaction ? Date.now() : null,
          reaction ? text : null,
          ringId,
        ),
    audit(env, actorId, reaction ? "ring.react" : "ring.unreact", { ring_id: ringId, reaction, ...(reaction && text ? { text } : {}) }),
  ]);
  return { ok: true, ownerId: ring.user_id };
}
