import { env, SELF } from "cloudflare:test";
import { haSignature, randomToken, sha256Hex } from "../src/lib/crypto";

export const ORIGIN = "http://localhost";

export async function makeUser(name: string, role: "friend" | "admin" = "friend") {
  const id = crypto.randomUUID();
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)").bind(id, name, role, Date.now()),
    env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(
      await sha256Hex(token),
      id,
      Date.now(),
      Date.now() + 3600_000,
    ),
  ]);
  return { id, cookie: `__Host-moomoo=${token}` };
}

export function call(cookie: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// Each push gets a timestamp no other push in this file uses (counting down from
// file load, well within the replay window), so identical bodies are never
// rejected as replays across tests. Deriving it from "now" can collide when two
// pushes straddle a second boundary.
const T0 = Math.floor(Date.now() / 1000);
let pushSeq = 0;

export async function haPush(event: unknown, opts: { ts?: number; secret?: string } = {}) {
  const body = JSON.stringify(event);
  const ts = String(opts.ts ?? T0 - (pushSeq++ % 240));
  const sig = await haSignature(opts.secret ?? env.HA_INGEST_SECRET, ts, body);
  return SELF.fetch(`${ORIGIN}/api/ha/events`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-moomoo-timestamp": ts, "x-moomoo-signature": sig },
    body,
  });
}
