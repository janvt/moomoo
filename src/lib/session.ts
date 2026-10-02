import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv, Env, User } from "../env";
import { randomToken, sha256Hex } from "./crypto";

export const SESSION_COOKIE = "__Host-moomoo";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function createSession(c: Context<AppEnv>, userId: string): Promise<void> {
  const token = randomToken();
  const now = Date.now();
  await c.env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now, now + SESSION_TTL_MS)
    .run();
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    // __Host- requires Secure; browsers treat http://localhost as a secure context.
    secure: true,
    sameSite: "Strict",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export async function destroySession(c: Context<AppEnv>): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
}

export async function userForSession(env: Env, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.id, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256Hex(token), Date.now())
    .first<User>();
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await userForSession(c.env, getCookie(c, SESSION_COOKIE));
  if (!user) return c.json({ error: "not_logged_in", message: "Log in first." }, 401);
  c.set("user", user);
  await next();
};

export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("user")?.role !== "admin") return c.json({ error: "forbidden", message: "Jan only." }, 403);
  await next();
};

/**
 * CSRF guard for cookie-authenticated mutations. The session cookie is
 * SameSite=Strict already; this also rejects any cross-origin request.
 */
export const requireSameOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("Origin") !== c.env.ORIGIN) {
    return c.json({ error: "bad_origin", message: "Cross-origin request refused." }, 403);
  }
  await next();
};
