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
          // Throwaway key for tests only (generated with `npm run vapid`).
          VAPID_PRIVATE_JWK: '{"kty":"EC","crv":"P-256","x":"6pzGTFNOM6fgU-HeQ5VHY88k3Sd_RJaChVaFcIReXQo","y":"dY7Y3-fK4rJ5rNesd1nHAGkpg5GfCwQD3i_Fh5s_ovk","d":"tVit_p33qKMqsxc_dKPVf94vW0ox-c8ygQ03KU1r1gg"}',
          VAPID_SUBJECT: "https://moomoo.test",
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/setup.ts"] },
});
