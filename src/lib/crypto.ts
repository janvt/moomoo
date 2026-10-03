const enc = new TextEncoder();

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function base64url(buf: Uint8Array): string {
  let s = "";
  for (const b of buf) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? enc.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

/**
 * Signature HA attaches to pushes. Home Assistant templates have sha256 but no
 * HMAC, so this is an envelope MAC: the secret wraps a fixed-length message
 * (timestamp + body digest), which rules out length-extension forgeries.
 *
 *   sig = sha256(secret + "." + ts + "." + sha256(body) + "." + secret)
 *
 * Must match the template in home-assistant/secrets.example.yaml.
 */
export async function haSignature(secret: string, ts: string, body: Uint8Array | string): Promise<string> {
  return sha256Hex(`${secret}.${ts}.${await sha256Hex(body)}.${secret}`);
}

/**
 * Signature the backend attaches to its webhook call, so a leaked webhook URL
 * alone can't ring the bell. Same envelope as haSignature, with its own secret
 * (HA_RING_SECRET) and the ring as the message:
 *
 *   sig = sha256(secret + "." + ts + "." + sha256(pattern + "." + ring_id) + "." + secret)
 *
 * Must match moomoo_ring_check in home-assistant/secrets.example.yaml.
 */
export async function ringSignature(secret: string, ts: number, pattern: string, ringId: string): Promise<string> {
  return sha256Hex(`${secret}.${ts}.${await sha256Hex(`${pattern}.${ringId}`)}.${secret}`);
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
