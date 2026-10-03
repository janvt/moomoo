import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          RP_ID: "localhost",
          ORIGIN: "http://localhost",
          HA_WEBHOOK_URL: "https://ha.test/api/webhook/test",
          HA_INGEST_SECRET: "test-secret",
          HA_RING_SECRET: "test-ring-secret",
          AUTH_COOKIE_SECRET: "test-cookie-secret",
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/setup.ts"] },
});
