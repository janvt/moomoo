import { encodeCBOR } from "@levischuck/tiny-cbor";
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { base64url, sha256Hex } from "../src/lib/crypto";
import { ORIGIN } from "./helpers";

const enc = new TextEncoder();
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const sha = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) (out.set(p, i), (i += p.length));
  return out;
};

/** WebCrypto returns raw r||s; WebAuthn wants ASN.1 DER. */
function rawToDer(raw: Uint8Array) {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    b = b.slice(i);
    return b[0] & 0x80 ? concat(new Uint8Array([0]), b) : b;
  };
  const r = int(raw.slice(0, 32));
  const s = int(raw.slice(32));
  return concat(new Uint8Array([0x30, r.length + s.length + 4, 0x02, r.length]), r, new Uint8Array([0x02, s.length]), s);
}

/** A software passkey: ES256, "none" attestation, discoverable. */
async function softAuthenticator(origin = ORIGIN, rpId = "localhost") {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
  const credId = crypto.getRandomValues(new Uint8Array(16));
  const rpIdHash = await sha(enc.encode(rpId));
  let counter = 0;
  const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

  return {
    async create(options: any) {
      const clientDataJSON = enc.encode(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
      const cose = encodeCBOR(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, fromB64url(jwk.x!)], [-3, fromB64url(jwk.y!)]]));
      const authData = concat(rpIdHash, new Uint8Array([0x45]), u32(counter), new Uint8Array(16), new Uint8Array([0, credId.length]), credId, cose);
      const attestationObject = encodeCBOR(new Map<string, any>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
      return {
        id: base64url(credId),
        rawId: base64url(credId),
        type: "public-key",
        clientExtensionResults: {},
        response: { clientDataJSON: base64url(clientDataJSON), attestationObject: base64url(attestationObject), transports: ["internal"] },
      };
    },
    async get(options: any) {
      counter++;
      const clientDataJSON = enc.encode(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false }));
      const authData = concat(rpIdHash, new Uint8Array([0x05]), u32(counter));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, concat(authData, await sha(clientDataJSON))));
      return {
        id: base64url(credId),
        rawId: base64url(credId),
        type: "public-key",
        clientExtensionResults: {},
        response: { clientDataJSON: base64url(clientDataJSON), authenticatorData: base64url(authData), signature: base64url(rawToDer(raw)) },
      };
    },
  };
}

const post = (path: string, body?: unknown, cookie = "") =>
  SELF.fetch(`${ORIGIN}/api${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const sessionCookie = (res: Response) => res.headers.get("set-cookie")?.split(";")[0] ?? "";

async function inviteFor(name: string) {
  const id = crypto.randomUUID();
  const token = `invite-${crypto.randomUUID()}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, 'friend', ?)").bind(id, name, Date.now()),
    env.DB.prepare("INSERT INTO invites (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)").bind(
      await sha256Hex(token),
      id,
      Date.now() + 60_000,
      Date.now(),
    ),
  ]);
  return token;
}

describe("passkeys", () => {
  it("enrols via invite, then logs in", async () => {
    const invite = await inviteFor("pk-friend");
    const authr = await softAuthenticator();

    const opts: any = await (await post("/auth/register/options", { invite })).json();
    expect(opts.options.rp.id).toBe("localhost");
    const reg = await post("/auth/register/verify", { flow_id: opts.flow_id, response: await authr.create(opts.options) });
    expect(reg.status).toBe(200);
    const me = await SELF.fetch(`${ORIGIN}/api/me`, { headers: { cookie: sessionCookie(reg) } });
    expect(((await me.json()) as any).user.name).toBe("pk-friend");

    // The invite is single use.
    expect((await post("/auth/register/options", { invite })).status).toBe(400);

    const lo: any = await (await post("/auth/login/options")).json();
    const login = await post("/auth/login/verify", { flow_id: lo.flow_id, response: await authr.get(lo.options) });
    expect(login.status).toBe(200);
    const me2 = await SELF.fetch(`${ORIGIN}/api/me`, { headers: { cookie: sessionCookie(login) } });
    expect(me2.status).toBe(200);

    // Challenges are single use too.
    expect((await post("/auth/login/verify", { flow_id: lo.flow_id, response: await authr.get(lo.options) })).status).toBe(400);
  });

  it("lets one invite register only one passkey, even when two verifies race", async () => {
    const invite = await inviteFor("pk-race");
    const [a, b] = [await softAuthenticator(), await softAuthenticator()];
    const optsA: any = await (await post("/auth/register/options", { invite })).json();
    const optsB: any = await (await post("/auth/register/options", { invite })).json();
    const [ra, rb] = await Promise.all([
      post("/auth/register/verify", { flow_id: optsA.flow_id, response: await a.create(optsA.options) }),
      post("/auth/register/verify", { flow_id: optsB.flow_id, response: await b.create(optsB.options) }),
    ]);
    expect([ra.status, rb.status].sort()).toEqual([200, 400]);
    const user = await env.DB.prepare("SELECT id FROM users WHERE name = 'pk-race'").first<{ id: string }>();
    const creds = await env.DB.prepare("SELECT COUNT(*) AS n FROM credentials WHERE user_id = ?").bind(user!.id).first<{ n: number }>();
    expect(creds!.n).toBe(1);
    // The loser's passkey must not be able to log in.
    const loser = ra.status === 400 ? a : b;
    const lo: any = await (await post("/auth/login/options")).json();
    expect((await post("/auth/login/verify", { flow_id: lo.flow_id, response: await loser.get(lo.options) })).status).toBe(400);
  });

  it("rejects a passkey ceremony from another origin", async () => {
    const invite = await inviteFor("pk-phished");
    const evil = await softAuthenticator("https://moomoo-login.example");
    const opts: any = await (await post("/auth/register/options", { invite })).json();
    const reg = await post("/auth/register/verify", { flow_id: opts.flow_id, response: await evil.create(opts.options) });
    expect(reg.status).toBe(400);
  });

  it("logout ends the session", async () => {
    const invite = await inviteFor("pk-logout");
    const authr = await softAuthenticator();
    const opts: any = await (await post("/auth/register/options", { invite })).json();
    const cookie = sessionCookie(await post("/auth/register/verify", { flow_id: opts.flow_id, response: await authr.create(opts.options) }));
    await post("/auth/logout", undefined, cookie);
    expect((await SELF.fetch(`${ORIGIN}/api/me`, { headers: { cookie } })).status).toBe(401);
  });
});
