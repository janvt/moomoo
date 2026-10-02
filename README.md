# MooMoo

An internet-connected cowbell in Jan's apartment, and the website a friend in Germany uses to ring it.
This repo has the site, the backend (one Cloudflare Worker with D1), and the Home Assistant glue.

```
Friend's phone ──> moomoo.ing (Worker: static site + /api, D1)
                        │  POST {pattern, ring_id}  → Nabu Casa cloudhook (secret URL)
                        ▼
                  Home Assistant ──> ESPHome "moomoo"
                        │  signed POST /api/ha/events
                        └──> ring verdicts (rung / denied + message) and state (sleep, online)
```

- The browser never sees an HA URL, token or webhook id. The Worker holds no HA token, and HA exposes a single webhook.
- **The backend** owns auth (passkeys), cooldown and rate limits.
- **HA has the final say**: sleep mode, availability and its own cooldown. It reports each verdict back, together with a message that is shown to the friend.

## Ring flow

1. `POST /api/ring {pattern}`. The backend checks the pattern whitelist (`tinkle`, `quiet`, `loud`, `obnoxious`, the profile names of `script.moomoo_ring`), that no ring is pending, the global cooldown, the hourly cap and offline state.
2. The backend POSTs `{"pattern", "ring_id"}` to `HA_WEBHOOK_URL` and returns `202 {ring}` with status `pending`. If the webhook call fails, the ring becomes `failed`.
3. The HA automation `MooMoo: remote ring` either runs `script.moomoo_ring` with that profile (which calls the device's `esphome.moomoo_ring` action) or denies with a reason, then calls `rest_command.moomoo_push` with `{type: "ring_result", ring_id, status, message}`.
4. The frontend polls `GET /api/rings/:id` until the ring is no longer pending. If HA hasn't answered after `ring_timeout_seconds` (45 s), the ring becomes `lost`.

An HA webhook trigger always answers `200` with an empty body, so the verdict has to come back asynchronously. That is why HA calls back instead of replying in the webhook response.

## Rules

Cooldown (10 s, global), rings per hour per friend (12) and the HA answer timeout (45 s) are editable in the Barn office.

HA adds its own cooldown that lasts as long as the profile is actually playing (`durations` in the package: tinkle 3 s, quiet 5 s, loud 6 s, obnoxious 21 s). A ring that arrives mid-swing is denied with "The bell is still swinging" instead of being silently dropped by the firmware.

## Setup

Requires Node 22 or newer (pinned via Volta).

```bash
npm install
npx wrangler d1 create moomoo          # put the database_id into wrangler.jsonc
npm run db:migrate:remote
openssl rand -hex 32                   # → HA_INGEST_SECRET (and into HA secrets.yaml)
npx wrangler secret put HA_INGEST_SECRET
npx wrangler secret put HA_WEBHOOK_URL # the https://hooks.nabu.casa/... URL, see below
npm run deploy                         # custom domain moomoo.ing is attached by wrangler
npm run invite -- --name Jan --role admin --remote
```

Open the printed invite link on your phone and create a passkey. Then invite the friend from the **Barn office** (Herd → Invite) and send her the one-time link. Invite links are valid for 7 days. Issue a new one for each additional device.

### Home Assistant

1. Enable packages in `configuration.yaml`:
   ```yaml
   homeassistant:
     packages: !include_dir_named packages
   ```
2. Copy [`home-assistant/packages/moomoo.yaml`](home-assistant/packages/moomoo.yaml) to `<config>/packages/`.
3. Add both entries from [`home-assistant/secrets.example.yaml`](home-assistant/secrets.example.yaml) to `secrets.yaml`, with a fresh webhook id and the same `HA_INGEST_SECRET` used above.
4. Restart HA. Open the automation **MooMoo: remote ring**, click the webhook trigger's ⋮ menu and enable the Nabu Casa cloud webhook. Copy that URL into `wrangler secret put HA_WEBHOOK_URL`.
5. The package expects `script.moomoo_ring` (your profile script), `binary_sensor.living_room_moomoo_bell_at_centre` (read only to tell online from offline) and `input_boolean.awake` (off = asleep).

The webhook only accepts the four profile names. The maintenance buttons (`Test quarter turn`, `Re-home`, `Play tuning`) and the tuning numbers are not referenced anywhere, so the webhook can't reach them. To add a profile, add it to `script.moomoo_ring`, to `allowed` in the package and to `PATTERNS` in [`src/env.ts`](src/env.ts).

"Last rung" on the site is the latest ring HA confirmed. Rings started inside HA, such as "Play tuning", don't count.

### HA → backend signature

HA templates have `sha256` but no HMAC, so pushes use an envelope MAC that length extension can't forge:

```
X-MooMoo-Timestamp: <unix seconds>
X-MooMoo-Signature: sha256(secret + "." + ts + "." + sha256(body) + "." + secret)
```

The Worker hashes the exact bytes it receives, rejects timestamps more than ±5 minutes off, and accepts each signature only once. The template lives in `secrets.yaml` because it embeds the secret. See `haSignature` in [`src/lib/crypto.ts`](src/lib/crypto.ts).

## Development

```bash
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run invite -- --name Jan --role admin   # prints a localhost invite link
npm run dev                                 # http://localhost:8787
npm test                                    # vitest in the Workers runtime (rings, passkeys, HA ingest)
npm run typecheck
```

Passkeys work on `http://localhost` in Chrome and Safari. `--local-upstream` in the `dev` script stops wrangler from rewriting the Origin header to `moomoo.ing`, which would otherwise trip the CSRF check.

## Security notes

- The session is an opaque random token, stored hashed, in an `__Host-` cookie that is HttpOnly, Secure and SameSite=Strict. It lasts 30 days.
- Every cookie-authenticated mutation must carry `Origin == ORIGIN`. The API never sends CORS headers.
- Invite tokens and WebAuthn challenges are single use. Invites and sessions are stored only as SHA-256 hashes.
- The static assets get a strict CSP and security headers via [`public/_headers`](public/_headers). The frontend never uses `innerHTML` for data.
- Rings, setting changes and invites are written to `audit_log`, which is visible in the Barn office.
- Rotation: if the webhook URL leaks, generate a new `moomoo_webhook_id`, re-enable the cloudhook and update `HA_WEBHOOK_URL`. If the ingest secret leaks, change it in both places.

## Later (not built)

- **Credit economy**: per-pattern credits paid for in chocolate, Jan-approved redemptions, a monthly free obnoxious ring. Removed from v1.

- **Her own MooMoo**: her ESPHome device would call the backend directly via `http_request`, authenticated like HA with a per-device secret. The backend would then ring the other bell. A `devices` table and a second webhook URL would cover it.
- **Notifications** (Telegram or email) after each ring: hook into `resolveRing`.
