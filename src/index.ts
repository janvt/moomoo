import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { sweep } from "./lib/db";
import { requireAdmin, requireSameOrigin, requireUser } from "./lib/session";
import { admin } from "./routes/admin";
import { api } from "./routes/api";
import { auth } from "./routes/auth";
import { ha } from "./routes/ha";

const app = new Hono<AppEnv>();

app.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

// HA authenticates with its own signature, not cookies, so no origin check.
app.route("/api/ha", ha);

// No CORS headers are ever sent: the API is same-origin only.
app.use("/api/*", requireSameOrigin);
app.route("/api/auth", auth);

app.use("/api/admin/*", requireUser, requireAdmin);
app.route("/api/admin", admin);

app.use("/api/*", requireUser);
app.route("/api", api);

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "internal", message: "Something went moo." }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(sweep(env));
  },
} satisfies ExportedHandler<Env>;
