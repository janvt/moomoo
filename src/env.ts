export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  RP_ID: string;
  RP_NAME: string;
  ORIGIN: string;
  HA_WEBHOOK_URL: string;
  HA_INGEST_SECRET: string;
  HA_RING_SECRET: string;
  AUTH_COOKIE_SECRET: string;
  AUTH_LIMITER: RateLimit;
  /** Web Push: VAPID private key as a P-256 JWK (secret) and a mailto:/https: contact (var). */
  VAPID_PRIVATE_JWK: string;
  VAPID_SUBJECT: string;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

export type Role = "friend" | "admin";

export interface User {
  id: string;
  name: string;
  role: Role;
}

export type AppEnv = { Bindings: Env; Variables: { user: User } };

/**
 * Ring patterns the site may request. Each is a profile name of HA's
 * script.moomoo_ring (and is whitelisted again in the HA package); anything
 * else is rejected before it reaches HA.
 */
export const PATTERNS = {
  tinkle: { label: "Tinkle" },
  quiet: { label: "Quiet" },
  loud: { label: "Loud" },
  obnoxious: { label: "Obnoxious" },
} as const;

export type Pattern = keyof typeof PATTERNS;

export function isPattern(v: unknown): v is Pattern {
  return typeof v === "string" && Object.hasOwn(PATTERNS, v);
}

/** Reactions Jan can put on a friend's ring. */
export const REACTIONS = {
  heart: "❤️",
  fire: "🔥",
  joy: "😂",
  eggplant: "🍆",
} as const;

export type Reaction = keyof typeof REACTIONS;

export function isReaction(v: unknown): v is Reaction {
  return typeof v === "string" && Object.hasOwn(REACTIONS, v);
}
