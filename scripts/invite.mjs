#!/usr/bin/env node
// Bootstrap a user and a one-time passkey invite link, straight in D1.
// Only needed for the first admin; after that, invite friends from the Barn office.
//
//   npm run invite -- --name Jan --role admin            # local D1 (wrangler dev)
//   npm run invite -- --name Jan --role admin --remote   # production D1
//
// Admin invites are valid for 24 hours, friend invites for 7 days.
//
// Re-running for an existing name just issues a new invite (e.g. for another device).

import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    name: { type: "string" },
    role: { type: "string", default: "friend" },
    remote: { type: "boolean", default: false },
    origin: { type: "string" },
  },
});
if (!values.name || !["friend", "admin"].includes(values.role)) {
  console.error("Usage: npm run invite -- --name <name> [--role friend|admin] [--remote] [--origin https://moomoo.ing]");
  process.exit(1);
}

const sql = (s) => `'${String(s).replaceAll("'", "''")}'`;
const token = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(token).digest("hex");
const now = Date.now();
// Admin invites are admin-level bearer tokens until used, so they expire sooner.
const expires = now + (values.role === "admin" ? 24 : 7 * 24) * 60 * 60 * 1000;
const newId = randomUUID();

const statements = `
INSERT OR IGNORE INTO users (id, name, role, created_at) VALUES (${sql(newId)}, ${sql(values.name)}, ${sql(values.role)}, ${now});
INSERT INTO invites (token_hash, user_id, expires_at, created_at)
  SELECT ${sql(tokenHash)}, id, ${expires}, ${now} FROM users WHERE name = ${sql(values.name)};
INSERT INTO audit_log (actor_id, action, detail, created_at) VALUES (NULL, 'invite.bootstrap', ${sql(JSON.stringify({ name: values.name }))}, ${now});
`;

execFileSync("npx", ["wrangler", "d1", "execute", "moomoo", values.remote ? "--remote" : "--local", "--command", statements], {
  stdio: ["ignore", "ignore", "inherit"],
});

const origin = values.origin ?? (values.remote ? "https://moomoo.ing" : "http://localhost:8787");
console.log(`\nInvite for ${values.name} (valid ${values.role === "admin" ? "24 hours" : "7 days"}, single use):\n\n  ${origin}/#/invite/${token}\n`);
