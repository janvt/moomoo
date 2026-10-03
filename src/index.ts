import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { sweep } from "./lib/db";
import { afterActivityAll } from "./lib/activity";
import { maybePlayWakeQueue } from "./lib/wakequeue";
import { requireAdmin, requireSameOrigin, requireUser } from "./lib/session";
import { admin } from "./routes/admin";
import { api } from "./routes/api";
import { auth } from "./routes/auth";
import { ha } from "./routes/ha";
import { push } from "./routes/push";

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
// The auth endpoints are the only ones reachable without a session: rate limit them per IP.
app.use("/api/auth/*", async (c, next) => {
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const { success } = await c.env.AUTH_LIMITER.limit({ key: ip });
  if (!success) return c.json({ error: "rate_limited", message: "Too many tries. Give it a minute." }, 429);
  await next();
});
app.route("/api/auth", auth);

app.use("/api/admin/*", requireUser, requireAdmin);
app.route("/api/admin", admin);

app.use("/api/*", requireUser);
app.route("/api/push", push);
app.route("/api", api);

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "internal", message: "Something went moo." }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      sweep(env)
        .then(() => maybePlayWakeQueue(env))
        // Demotions happen quietly through decay; achievements can be time-based. Hourly.
        .then(() => afterActivityAll(env)),
    );
  },
} satisfies ExportedHandler<Env>;
