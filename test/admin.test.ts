import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/lib/crypto";
import { call, makeUser } from "./helpers";

async function addPasskey(userId: string) {
  const id = `cred-${crypto.randomUUID()}`;
  await env.DB.prepare("INSERT INTO credentials (id, user_id, public_key, counter, created_at) VALUES (?, ?, ?, 0, ?)")
    .bind(id, userId, new Uint8Array([1]), Date.now())
    .run();
  return id;
}

async function addInvite(userId: string, ttlMs = 60_000) {
  await env.DB.prepare("INSERT INTO invites (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(crypto.randomUUID()), userId, Date.now() + ttlMs, Date.now())
    .run();
}

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql).bind(...args).first<{ n: number }>())!.n;

describe("revoking access", () => {
  it("lists passkeys, sessions and open invites per user", async () => {
    const jan = await makeUser("a-jan", "admin");
    const friend = await makeUser("a-friend");
    await addPasskey(friend.id);
    await addInvite(friend.id);
    const o: any = await (await call(jan.cookie, "GET", "/api/admin/overview")).json();
    const f = o.users.find((u: any) => u.id === friend.id);
    expect(f).toMatchObject({ sessions: 1, open_invites: 1, is_me: false });
    expect(f.passkeys).toHaveLength(1);
    expect(f.passkeys[0]).not.toHaveProperty("public_key");
    expect(o.users.find((u: any) => u.id === jan.id).is_me).toBe(true);
  });

  it("signs a friend out everywhere", async () => {
    const jan = await makeUser("a-jan2", "admin");
    const friend = await makeUser("a-friend2");
    expect((await call(friend.cookie, "GET", "/api/me")).status).toBe(200);
    expect((await call(jan.cookie, "POST", `/api/admin/users/${friend.id}/sessions/revoke`)).status).toBe(200);
    expect((await call(friend.cookie, "GET", "/api/me")).status).toBe(401);
  });

  it("keeps the admin's own current session when signing out their other devices", async () => {
    const jan = await makeUser("a-jan3", "admin");
    // A second session for Jan on another device.
    await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Hex("other-device"), jan.id, Date.now(), Date.now() + 60_000)
      .run();
    const res: any = await (await call(jan.cookie, "POST", `/api/admin/users/${jan.id}/sessions/revoke`)).json();
    expect(res.revoked).toBe(1);
    expect((await call(jan.cookie, "GET", "/api/me")).status).toBe(200);
  });

  it("cancels open invites", async () => {
    const jan = await makeUser("a-jan4", "admin");
    const friend = await makeUser("a-friend4");
    await addInvite(friend.id);
    await call(jan.cookie, "POST", `/api/admin/users/${friend.id}/invites/cancel`);
    expect(await count("SELECT COUNT(*) AS n FROM invites WHERE user_id = ? AND expires_at > ?", friend.id, Date.now())).toBe(0);
  });

  it("locks a friend out completely", async () => {
    const jan = await makeUser("a-jan5", "admin");
    const friend = await makeUser("a-friend5");
    await addPasskey(friend.id);
    await addPasskey(friend.id);
    await addInvite(friend.id);
    const res: any = await (await call(jan.cookie, "POST", `/api/admin/users/${friend.id}/lockout`)).json();
    expect(res).toMatchObject({ ok: true, passkeys: 2, sessions: 1, invites: 1 });
    expect((await call(friend.cookie, "GET", "/api/me")).status).toBe(401);
    expect(await count("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?", friend.id)).toBe(0);
  });

  it("won't let the admin lock themselves out or delete their last passkey", async () => {
    const jan = await makeUser("a-jan6", "admin");
    const only = await addPasskey(jan.id);
    expect((await call(jan.cookie, "POST", `/api/admin/users/${jan.id}/lockout`)).status).toBe(400);
    expect((await call(jan.cookie, "DELETE", `/api/admin/credentials/${only}`)).status).toBe(400);
    const second = await addPasskey(jan.id);
    expect((await call(jan.cookie, "DELETE", `/api/admin/credentials/${second}`)).status).toBe(200);
    expect(await count("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?", jan.id)).toBe(1);
  });

  it("deletes a friend's passkey", async () => {
    const jan = await makeUser("a-jan7", "admin");
    const friend = await makeUser("a-friend7");
    const k = await addPasskey(friend.id);
    expect((await call(jan.cookie, "DELETE", `/api/admin/credentials/${k}`)).status).toBe(200);
    expect(await count("SELECT COUNT(*) AS n FROM credentials WHERE id = ?", k)).toBe(0);
  });

  it("is admin only", async () => {
    const friend = await makeUser("a-friend8");
    const other = await makeUser("a-friend9");
    expect((await call(friend.cookie, "POST", `/api/admin/users/${other.id}/lockout`)).status).toBe(403);
    expect((await call(friend.cookie, "POST", `/api/admin/users/${other.id}/sessions/revoke`)).status).toBe(403);
  });

  it("gives admin invites 24 hours and friend invites 7 days", async () => {
    const jan = await makeUser("a-jan10", "admin");
    const friend = await makeUser("a-friend10");
    const hours = async (userId: string) => {
      const r: any = await (await call(jan.cookie, "POST", "/api/admin/invites", { user_id: userId })).json();
      return Math.round((r.expires_at - Date.now()) / 3_600_000);
    };
    expect(await hours(jan.id)).toBe(24);
    expect(await hours(friend.id)).toBe(7 * 24);
  });
});
