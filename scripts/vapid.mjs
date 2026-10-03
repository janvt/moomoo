#!/usr/bin/env node
// Generates a VAPID key pair for Web Push. Store the private JWK as a Worker secret:
//
//   npm run vapid
//   npx wrangler secret put VAPID_PRIVATE_JWK     # paste the JSON line
//
// The public key is derived from it at runtime; nothing else needs configuring.
// Rotating it invalidates every existing subscription (devices must re-enable).
const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
console.log(JSON.stringify({ kty, crv, x, y, d }));
