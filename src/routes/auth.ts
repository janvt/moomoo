import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv, User } from "../env";
import { hmacSha256Hex, randomToken, sha256Hex, timingSafeEqual } from "../lib/crypto";
import { audit } from "../lib/db";
import { createSession, destroySession } from "../lib/session";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const LOGIN_COOKIE = "__Host-moomoo-login";

export const auth = new Hono<AppEnv>();

/**
 * Anonymous callers must not be able to write to D1. The login challenge
 * therefore lives in a short-lived signed cookie, not a challenges row:
 *   <expires_at>.<challenge>.<hmac(AUTH_COOKIE_SECRET, "login.<expires_at>.<challenge>")>
 * Single use is enforced after a passkey signature verifies (see markChallengeUsed).
 */
async function issueLoginChallenge(c: Context<AppEnv>, challenge: string): Promise<void> {
  const exp = Date.now() + CHALLENGE_TTL_MS;
  const mac = await hmacSha256Hex(c.env.AUTH_COOKIE_SECRET, `login.${exp}.${challenge}`);
  setCookie(c, LOGIN_COOKIE, `${exp}.${challenge}.${mac}`, {
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
    path: "/",
    maxAge: CHALLENGE_TTL_MS / 1000,
  });
}

async function takeLoginChallenge(c: Context<AppEnv>): Promise<{ challenge: string; exp: number } | null> {
  const raw = getCookie(c, LOGIN_COOKIE);
  deleteCookie(c, LOGIN_COOKIE, { path: "/", secure: true });
  const m = raw?.match(/^(\d{13})\.([A-Za-z0-9_-]{16,128})\.([0-9a-f]{64})$/);
  if (!m) return null;
  const [, expStr, challenge, mac] = m;
  const exp = Number(expStr);
  if (exp < Date.now()) return null;
  const expected = await hmacSha256Hex(c.env.AUTH_COOKIE_SECRET, `login.${exp}.${challenge}`);
  return timingSafeEqual(mac, expected) ? { challenge, exp } : null;
}

/** Records a verified login challenge; false if it was already used (a replay). */
async function markChallengeUsed(c: Context<AppEnv>, challenge: string, exp: number): Promise<boolean> {
  const res = await c.env.DB.prepare("INSERT OR IGNORE INTO challenges (id, challenge, kind, expires_at) VALUES (?, ?, 'login', ?)")
    .bind(`used:${await sha256Hex(challenge)}`, "", exp)
    .run();
  return res.meta.changes === 1;
}

async function inviteUser(c: { env: AppEnv["Bindings"] }, inviteHash: string): Promise<User | null> {
  return c.env.DB.prepare(
    `SELECT u.id, u.name, u.role FROM invites i JOIN users u ON u.id = i.user_id
     WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ?`,
  )
    .bind(inviteHash, Date.now())
    .first<User>();
}

async function takeChallenge(c: { env: AppEnv["Bindings"] }, flowId: unknown, kind: "register") {
  if (typeof flowId !== "string") return null;
  // DELETE ... RETURNING makes each challenge single-use.
  return c.env.DB.prepare(
    "DELETE FROM challenges WHERE id = ? AND kind = ? AND expires_at > ? RETURNING challenge, invite_hash",
  )
    .bind(flowId, kind, Date.now())
    .first<{ challenge: string; invite_hash: string | null }>();
}

auth.post("/register/options", async (c) => {
  const { invite } = await c.req.json<{ invite?: string }>().catch(() => ({ invite: undefined }));
  if (typeof invite !== "string") return c.json({ error: "bad_invite", message: "That invite link is broken." }, 400);
  const inviteHash = await sha256Hex(invite);
  const user = await inviteUser(c, inviteHash);
  if (!user) return c.json({ error: "bad_invite", message: "This invite link is used up or expired. Ask Jan for a new one." }, 400);

  const { results: existing } = await c.env.DB.prepare("SELECT id, transports FROM credentials WHERE user_id = ?")
    .bind(user.id)
    .all<{ id: string; transports: string | null }>();

  const options = await generateRegistrationOptions({
    rpName: c.env.RP_NAME,
    rpID: c.env.RP_ID,
    userName: user.name,
    userDisplayName: user.name,
    userID: new Uint8Array(new TextEncoder().encode(user.id)),
    attestationType: "none",
    excludeCredentials: existing.map((e) => ({ id: e.id, transports: e.transports ? JSON.parse(e.transports) : undefined })),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });

  const flowId = randomToken(16);
  await c.env.DB.prepare("INSERT INTO challenges (id, challenge, kind, invite_hash, expires_at) VALUES (?, ?, 'register', ?, ?)")
    .bind(flowId, options.challenge, inviteHash, Date.now() + CHALLENGE_TTL_MS)
    .run();
  return c.json({ flow_id: flowId, options, name: user.name });
});

auth.post("/register/verify", async (c) => {
  const body = await c.req.json<{ flow_id?: string; response?: RegistrationResponseJSON }>().catch(() => ({}) as never);
  const ch = await takeChallenge(c, body.flow_id, "register");
  if (!ch?.invite_hash || !body.response) return c.json({ error: "expired", message: "That took too long. Try again." }, 400);
  const user = await inviteUser(c, ch.invite_hash);
  if (!user) return c.json({ error: "bad_invite", message: "This invite link is used up or expired." }, 400);

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: ch.challenge,
      expectedOrigin: c.env.ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: false,
    });
  } catch (e) {
    return c.json({ error: "passkey_failed", message: `Passkey setup failed: ${(e as Error).message}` }, 400);
  }
  if (!verification.verified) return c.json({ error: "passkey_failed", message: "Passkey setup failed." }, 400);

  const { credential } = verification.registrationInfo;
  const now = Date.now();
  // Claim the invite on its own first. Only the request whose UPDATE wins gets to
  // store a credential; in a single batch the INSERT would run even if the claim
  // matched no row, letting two racing verifies both register.
  const claim = await c.env.DB.prepare(
    "UPDATE invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id",
  )
    .bind(now, ch.invite_hash, now)
    .first<{ user_id: string }>();
  if (claim?.user_id !== user.id) return c.json({ error: "bad_invite", message: "This invite link was just used." }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO credentials (id, user_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(credential.id, user.id, credential.publicKey, credential.counter, JSON.stringify(credential.transports ?? []), now),
    audit(c.env, user.id, "passkey.register", { credential: credential.id }),
  ]);

  await createSession(c, user.id);
  return c.json({ ok: true, user });
});

auth.post("/login/options", async (c) => {
  if (!c.env.AUTH_COOKIE_SECRET) throw new Error("AUTH_COOKIE_SECRET is not set");
  const options = await generateAuthenticationOptions({ rpID: c.env.RP_ID, userVerification: "preferred" });
  await issueLoginChallenge(c, options.challenge);
  return c.json({ options });
});

auth.post("/login/verify", async (c) => {
  const body = await c.req.json<{ response?: AuthenticationResponseJSON }>().catch(() => ({}) as never);
  const ch = await takeLoginChallenge(c);
  if (!ch || !body.response) return c.json({ error: "expired", message: "That took too long. Try again." }, 400);

  const cred = await c.env.DB.prepare("SELECT id, user_id, public_key, counter, transports FROM credentials WHERE id = ?")
    .bind(body.response.id)
    .first<{ id: string; user_id: string; public_key: ArrayBuffer; counter: number; transports: string | null }>();
  if (!cred) return c.json({ error: "unknown_passkey", message: "This passkey isn't registered here." }, 400);

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: ch.challenge,
      expectedOrigin: c.env.ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: false,
      credential: {
        id: cred.id,
        publicKey: new Uint8Array(cred.public_key),
        counter: cred.counter,
        transports: cred.transports ? JSON.parse(cred.transports) : undefined,
      },
    });
  } catch (e) {
    return c.json({ error: "passkey_failed", message: `Login failed: ${(e as Error).message}` }, 400);
  }
  if (!verification.verified) return c.json({ error: "passkey_failed", message: "Login failed." }, 400);
  if (!(await markChallengeUsed(c, ch.challenge, ch.exp))) {
    return c.json({ error: "expired", message: "That login was already used. Try again." }, 400);
  }

  await c.env.DB.prepare("UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?")
    .bind(verification.authenticationInfo.newCounter, Date.now(), cred.id)
    .run();
  await createSession(c, cred.user_id);
  return c.json({ ok: true });
});

auth.post("/logout", async (c) => {
  await destroySession(c);
  return c.json({ ok: true });
});
