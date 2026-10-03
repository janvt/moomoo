// Runs the project's Wrangler with the same Node that runs the calling script.
// `npx wrangler` would pick the first `node` on PATH instead (e.g. an old nvm
// version ahead of Volta), which Wrangler 4 refuses to run on.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

/** Runs wrangler with `args`; returns stdout. On failure prints Wrangler's own error and exits. */
export function wrangler(args) {
  try {
    return execFileSync(process.execPath, [bin, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    console.error(`\nwrangler ${args.slice(0, 3).join(" ")} failed:\n${String(e.stderr || e.stdout || e.message).trim()}`);
    process.exit(1);
  }
}
