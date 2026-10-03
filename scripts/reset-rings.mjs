#!/usr/bin/env node
// Deletes every ring (history, reactions, stats and the reign of terror start over).
// Asks for confirmation; for production it first prints a D1 Time Travel bookmark
// so the reset can be undone.
//
//   npm run reset-rings                              # local D1 (wrangler dev)
//   npm run reset-rings -- --remote                  # production
//   npm run reset-rings -- --remote --with-refusals  # also forget "blocked by the site"
//
// Users, passkeys, settings and the rest of the audit log are kept.

import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { remote: { type: "boolean", default: false }, "with-refusals": { type: "boolean", default: false } },
});
const where = values.remote ? "--remote" : "--local";
const target = values.remote ? "PRODUCTION (moomoo.ing)" : "local dev database";

const d1 = (sql) =>
  JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", "moomoo", where, "--json", "--command", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));

const [{ results: [counts] }] = d1(
  "SELECT (SELECT COUNT(*) FROM rings) AS rings, (SELECT COUNT(*) FROM rings WHERE reaction IS NOT NULL) AS reactions, (SELECT COUNT(*) FROM audit_log WHERE action = 'ring.refused') AS refusals",
);

console.log(`\nTarget: ${target}`);
console.log(`This deletes ${counts.rings} rings (${counts.reactions} with reactions).`);
console.log(
  values["with-refusals"]
    ? `It also deletes ${counts.refusals} "blocked by the site" entries from the audit log.`
    : `${counts.refusals} "blocked by the site" entries stay (add --with-refusals to delete them too).`,
);

if (values.remote) {
  const info = JSON.parse(execFileSync("npx", ["wrangler", "d1", "time-travel", "info", "moomoo", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  console.log(`\nUndo point (D1 Time Travel bookmark): ${info.bookmark}`);
  console.log(`To undo:  npx wrangler d1 time-travel restore moomoo --bookmark=${info.bookmark}`);
  console.log("(Restoring rolls back the WHOLE database to this moment, not just the rings.)");
}

if (!process.stdin.isTTY) {
  console.error("\nNeeds an interactive terminal to confirm. Nothing was deleted. No cow-boy scripting this one.");
  process.exit(1);
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
// Closing the input (Ctrl-D) aborts the question; that counts as "no".
const answer = await rl.question('\nType "reset rings" to confirm: ').catch(() => "");
rl.close();
if (answer.trim() !== "reset rings") {
  console.log("Not confirmed. Nothing was deleted. The herd stays put. 🐄");
  process.exit(1);
}

const statements = [
  "DELETE FROM rings;",
  values["with-refusals"] ? "DELETE FROM audit_log WHERE action = 'ring.refused';" : "",
  `INSERT INTO audit_log (actor_id, action, detail, created_at) VALUES (NULL, 'rings.reset', '${JSON.stringify({ rings: counts.rings, refusals: values["with-refusals"] ? counts.refusals : 0 })}', ${Date.now()});`,
].join("\n");
d1(statements);
console.log(`Done. ${counts.rings} rings deleted from the ${target}. The slate is clean, the herd has moo-ved on. 🐄`);
