import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Hono } from "hono";
import type { AppEnv, User } from "../env";
import { randomToken, sha256Hex } from "../lib/crypto";
import { audit } from "../lib/db";
import { createSession, destroySession } from "../lib/session";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export const auth = new Hono<AppEnv>();

async function inviteUser(c: { env: AppEnv["Bindings"] }, inviteHash: string): Promise<User | null> {
  return c.env.DB.prepare(
    `SELECT u.id, u.name, u.role FROM invites i JOIN users u ON u.id = i.user_id
     WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ?`,
  )
    .bind(inviteHash, Date.now())
    .first<User>();
}

async function takeChallenge(c: { env: AppEnv["Bindings"] }, flowId: unknown, kind: "register" | "login") {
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
  const options = await generateAuthenticationOptions({ rpID: c.env.RP_ID, userVerification: "preferred" });
  const flowId = randomToken(16);
  await c.env.DB.prepare("INSERT INTO challenges (id, challenge, kind, expires_at) VALUES (?, ?, 'login', ?)")
    .bind(flowId, options.challenge, Date.now() + CHALLENGE_TTL_MS)
    .run();
  return c.json({ flow_id: flowId, options });
});

auth.post("/login/verify", async (c) => {
  const body = await c.req.json<{ flow_id?: string; response?: AuthenticationResponseJSON }>().catch(() => ({}) as never);
  const ch = await takeChallenge(c, body.flow_id, "login");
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
