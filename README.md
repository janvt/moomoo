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
4. Once the bell has stopped, HA sends `{type: "ring_loudness", ring_id, loudness}`: the loudest second of the ring in dB SPL, from the firmware's INMP441 microphone (`sensor.moomoo_last_ring_loudness`). It's stored in `rings.loudness`, shown in the history (📢 87 dB) and the stats ("Loudest ring"), and feeds the Reign of Terror factor. Medley rings carry it in `medley_progress` instead. The dev board has no microphone, so its rings just have none.
5. The frontend polls `GET /api/rings/:id` until the ring is no longer pending. If HA hasn't answered after `ring_timeout_seconds` (45 s), the ring becomes `lost`.

An HA webhook trigger always answers `200` with an empty body, so the verdict has to come back asynchronously. That is why HA calls back instead of replying in the webhook response.

### Notes

She can add an optional note to a ring, up to 140 characters. It's cleaned server-side (`cleanNote`: no control characters, line breaks or bidi overrides; emoji kept) and stored with the ring. Both histories show it, and it's appended to Jan's HA notification: "Elly rang loud 📯: “wake up, it's cake time 🎂”". Like `from`, it's display data sent outside the ring signature.

## Rules

Cooldown (10 s, global), rings per hour per friend (12) and the HA answer timeout (45 s) are editable in the Barn office.

HA knows when the bell is actually moving: the firmware's **Ringing** sensor (`binary_sensor.moomoo_ringing`, or `binary_sensor.living_room_moomoo_ringing` on the dev board) is on while the ring, chaos or test-turn script runs. A ring that arrives mid-swing is denied with "The bell is still swinging" instead of being silently dropped by the firmware. A 3-second guard covers the moment between HA calling the bell and the sensor turning on. HA only reports "rung" once the sensor confirms the bell moved; if it doesn't turn on within 3 s, the ring is denied with "The bell didn't move" (reason `no_motion`). Until the sensor exists, HA falls back to assuming each ring takes 10 seconds.

## Reactions

Jan can react to a friend's ring that rang with ❤️ 🔥 😂 🍆. There's one reaction per ring, tapping it again clears it, and the friend sees "Jan: 🔥" in her ring history.

- **On the site:** buttons under each of her rings in "Reign of terror" (Jan's view only). They call `PUT /api/admin/rings/:id/reaction`.
- **On Jan's phone:** after one of her rings goes through, HA sends a notification ("Elly rang obnoxious 🚨") with the four emojis as action buttons. "MooMoo: reaction" turns the tap into a signed `{type: "reaction"}` push to `/api/ha/events`. The webhook tells HA whether to notify (`notify`) and who rang (`from`); both are display data outside the ring signature.



Everything is computed from the database on request. Days and hours are counted in Europe/Zurich time.

- **Bell page** (`GET /api/stats`; a friend sees her own, Jan sees everyone's): rings that rang (total and per profile), this week vs last, favourite profile, longest and current streak, busiest hour, tries while Jan slept, rings the site blocked (cooldown, hourly limit, offline, ring in flight).
- **Barn office** (`GET /api/admin/reliability`): outcome shares (rung, denied, failed, lost) for the last 30 days and all time, HA response time (median and p90, request to verdict), and the last or current HA outage.

Inputs beyond the `rings` table:
- Site refusals are logged as `ring.refused` in `audit_log`.
- HA sends a `reason` code with each denial (`asleep`, `away`, `offline`, `swinging`, `misconfigured`, `unknown_pattern`), stored in `rings.reason`.
- When an HA push arrives after more than 30 minutes of silence, the gap is logged as `ha.back`.

### Reaction storm

When Jan reacts, the friend's page plays an iMessage-style storm: about 36 copies of the emoji float up the screen over about 3 seconds, with a toast like "Jan reacted 🔥 to your loud ring". It plays live, within 15 seconds, if she has MooMoo open, otherwise the next time she opens it. `/api/me` reports her newest unseen reaction, and `POST /api/reactions/seen` marks it seen after it plays. Tracking this server-side (`users.reactions_seen_at`) means it plays once across Safari and the Home Screen app. With Reduce Motion on, a single emoji pops in the middle instead.

### Push notifications to the friend

When Jan reacts, from the site or from his HA notification, the friend gets a Web Push notification on her phone: "Jan reacted 🔥 to your obnoxious ring". Clearing a reaction sends nothing.

- **Turning it on:** she uses the Notifications card on her bell page. On iPhone, web push only works for sites added to the Home Screen (iOS 16.4+): Share → Add to Home Screen, open MooMoo from there, then "Turn on notifications". "Send a test" checks the whole chain.
- **Sending:** the Worker sends pushes itself ([`src/lib/webpush.ts`](src/lib/webpush.ts): RFC 8291 encryption and RFC 8292 VAPID on WebCrypto, no dependencies). It only sends to the real push services (Apple, Google, Mozilla, Microsoft). Subscriptions a push service reports as gone are deleted, and so are a user's subscriptions when they're locked out.
- **Setup:** `npm run vapid`, then `npx wrangler secret put VAPID_PRIVATE_JWK` with the printed JSON. Without it, push is off and the card says so. Rotating the key invalidates every subscription, so devices have to turn notifications on again.

### Wake-up medley ⏰

Rings HA denies because Jan is asleep, or out (`input_select.house_mode` is `sleep` or `away`), aren't lost. They join a queue (at most `wake_queue_max`, 10 by default, set under Rules in the Barn office; 0 turns it off), and her history shows "queued ⏰".

- **When Jan is awake and home** (`input_select.house_mode` changes to `home` or `cleaning`), HA's state push makes the site send one signed medley request, `pattern: "medley:tinkle;loud;rhythm:35-420,80-0;…"`, in the order she rang. Items are `;`-separated because a tap rhythm's compiled swings contain commas. An unknown home state doesn't hold the medley back. The list is part of the signed pattern. The same check also runs on page loads and from the hourly cron, in case a push was missed.
- **HA plays them one after another,** waiting until the Ringing sensor says each one has finished. `timer.moomoo_medley` keeps other rings out of the gaps. A ring that never moves isn't reported and goes back in the queue. After each ring HA sends a signed `medley_progress` event. The site then marks that ring as rung, with "Played in the wake-up medley ⏰" (or "Played when Jan got home 🏠" for rings tried while he was out), and pushes to whoever queued it: "Jan's up! Your loud ring just played (2 of 3)" or "Jan's home! …".
- **Failure handling.** If HA denies the medley (muted, back asleep, offline, mid-swing), its rings **fail**, with HA's reason ("Wake-up medley denied: …"). If the request never reaches HA, or HA starts but never finishes, the unplayed rings return to the queue (after 10 minutes in the second case). Played rings keep reason `asleep`, so they still count as "tried while Jan slept" and earn audacity points in the terror factor.
- **HA ring automation mode.** It runs in `parallel` mode so a long medley doesn't hold up new webhooks.

### Tap rhythms 🥁

Under the profile buttons, "🥁 Tap a rhythm" opens a tap pad. She taps a rhythm (2–40 taps within 15 s); a longer press means a bigger swing. ▶ Preview plays it on her phone as cowbell clonks, and the history has a ▶ to replay any rhythm ring.

- **The page** sends `POST /api/ring/rhythm {taps: [{t, d}], note}`: ms since the first tap, ms held. The ring is stored with pattern `rhythm` and the taps in `rings.rhythm`.
- **The Worker** ([`src/lib/rhythm.ts`](src/lib/rhythm.ts)) compiles the taps into swings: each hit swings out to alternating sides, sized 35–80 steps by press length. The clapper strikes as the bell turns, so the travel time is taken off the wait before each hit. Taps faster than the bell can swing land a little late. The swings go to HA inside the signed pattern: `rhythm:amp-gap,amp-gap,…`.
- **HA** checks the format and calls `esphome.moomoo_rhythm` with the amplitude and gap lists. Only the C6 Zero has that action; with the dev board selected, rhythms are denied.
- **The firmware's `rhythm` script** clamps everything again (hit count, amplitudes, gaps, total length) and plays it at fixed `rhythm_speed` / `rhythm_accel`. Those substitutions are mirrored in `RHYTHM` in `src/lib/rhythm.ts`; keep them in sync.
- Rhythms queue like any ring while Jan sleeps or is out, and play in the medley as their compiled swings.

### Global mute 🔇

`input_boolean.moomoo_mute` in HA silences everything: rings from moomoo.ing are denied first thing, before the sleep check, with reason `muted`. That means muted rings aren't queued, and a medley started while muted fails. `script.moomoo_ring` and `script.moomoo_chaos` also stop when it's on, unless called with `ignore_mute: true`. The dashboard tiles pass that, so Jan can still ring the bell by hand while friends can't; the webhook never does. HA includes the mute in its state updates, and the site shows a "🔇 MooMoo is on mute" pill. Put an optional reason in `input_text.moomoo_mute_reason` ("Zoom call until 3", max 100 characters). It's shown under the pill and in the denial message while muted, and hidden once unmuted. HA leaves the text in place, so clear it or overwrite it next time. After 90 minutes on mute, HA sends you a reminder (tagged `moomoo-mute-reminder`) with a 🔔 Unmute button. The reminder clears itself once the bell is unmuted. The ESPHome "Play tuning" button talks to the device directly and isn't covered.

### Reign of Terror factor

A 0–99 score per friend on the stats card, in [`src/lib/terror.ts`](src/lib/terror.ts):

- **Points per event.** Jan's reaction is the main signal: ❤️ 0.5, unreacted 1, 🔥 2, 😂 3.5, 🍆 8. A try while he slept earns 2.5, and a ring the site refused earns 0.3.
- **Multipliers on rings that rang.** By measured loudness when the bell's microphone heard the ring: ×1 at 90 dB, doubling every +10 dB, clamped to ×0.4–×2.5. Otherwise by profile: tinkle ×0.6, quiet ×0.8, loud ×1, obnoxious ×1.5. Night rings (22:00–07:00 Zurich) get an extra ×1.25.
- **Wake-up ambush.** A ring that plays in the wake-up medley counts ×1.5, plus 25% per extra ring in the same medley (combo capped at ×2). The bonus is its own category ("mostly wake-up ambushes ⏰"), while the reaction keeps the base points.
- **Decay.** Points have a 3-day half-life.
- **Score.** `100 × (1 − e^(−points/15))`, rounded and capped at 99. Anything below 1 counts as 0, so a quiet friend decays all the way to 0 instead of sitting on 1 for days. One obnoxious 🍆 alone makes a 👑 Cowbell Moo-narch.
- **Titles.** 😇 Saint Moo-ritz (exactly 0: fully forgiven), 🐄 Moo-dest Grazer, 🐮 Udder Mischief-Maker, 🤠 Cattle-ist of Chaos, 👑 Cowbell Moo-narch, 🔥 Bovine Reign of Terror, 🌋 Udderly Unhinged.

### Easter eggs

- **Promotion pushes.** When her Reign of Terror title changes, she gets a push: "🎉 You've been promoted to Cowbell Moo-narch 👑! Reign of Terror factor 64." or "📉 Demoted to Udder Mischief-Maker 🐮. The herd has calmed down (factor 22)." It's checked after anything that moves her score (a ring that rang, a try while Jan slept, a reaction, a medley ring) and hourly by the cron, because demotions happen quietly through decay. To avoid flapping, she's only demoted once she's 3 points below a title's threshold. Decay demotions are sent 09:00–21:00 Zurich time only, and the first evaluation is recorded without a push. The title she was last told about is `users.terror_level`; logic in [`src/lib/promotions.ts`](src/lib/promotions.ts).
- **The Viehschau 🎀.** Named after the Swiss cattle shows where cows win rosettes. Every achievement is a rosette: 95 of them, ranked Bronze, Silver and Gold rosette (15, 28 and 32) and Grand Champion (20), 30 of them secret. They range from "ring once" to "ring 1, 1, 2, 3, 5 times on five days in a row". Each is a pure predicate over her history in [`src/lib/achievements.ts`](src/lib/achievements.ts): add one by appending a line.
  - **When they're checked.** `afterActivity` runs after every ring attempt (refusals included), reaction, medley ring and notification opt-in, and hourly by the cron. It runs the promotion check first, so a new title counts straight away.
  - **Redemption rosettes.** Ten of them reward letting the Reign of Terror factor decay to 0: hitting 0 (once, 3 and 10 times), staying there (7, 30 and 100 days straight), fading out of a 🔥 Bovine Reign of Terror, being at 0 on Christmas morning, and two cheeky ones for bouncing straight back. `zeroSpells` in [`src/lib/terror.ts`](src/lib/terror.ts) replays her points to find each spell at 0, so a friend with history earns them on the first evaluation.
  - **Announcing them.** Unlocks are permanent (`user_achievements`). Each one gets a push ("🎀 New rosette at the Viehschau! Night Owl 🦉: …"); three or more at once are bundled into one push. Her open page plays a 🎀 storm with a toast, once (`seen_at`), and waits while the page is hidden.
  - **The card.** The collapsible Viehschau card on her bell page shows progress bars for countable ones and "???" for unearned secrets. The Barn office's Herd card shows her rosette count, and Jan's **🎀 Viehschau** tab (`#/viehschau`, `GET /api/admin/viehschau`) shows every friend's rosettes and recent unlocks. Unearned secrets stay hidden there too unless he ticks "Reveal secrets 🤫" (`?reveal=1`), which isn't remembered between visits. Its **🔄 Recompute rosettes** button (`POST /api/admin/viehschau/recompute`) checks every friend's title and rosettes right away instead of waiting for the hourly cron, e.g. after deploying new ones. It only adds (unlocks are permanent), pushes new ones as usual, and is recorded in the audit log.

## Setup

Requires Node 22 or newer (pinned via Volta).

```bash
npm install
npx wrangler d1 create moomoo          # put the database_id into wrangler.jsonc
npm run db:migrate:remote
openssl rand -hex 32                   # → HA_INGEST_SECRET (and into HA secrets.yaml)
npx wrangler secret put HA_INGEST_SECRET
openssl rand -hex 32                   # → HA_RING_SECRET, a different value (and into HA secrets.yaml)
npx wrangler secret put HA_RING_SECRET
openssl rand -hex 32                   # → AUTH_COOKIE_SECRET (Worker only)
npx wrangler secret put AUTH_COOKIE_SECRET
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
3. Add the three entries from [`home-assistant/secrets.example.yaml`](home-assistant/secrets.example.yaml) to `secrets.yaml`: a fresh webhook id, `moomoo_signature` with `HA_INGEST_SECRET`, and `moomoo_ring_check` with `HA_RING_SECRET`.
4. Restart HA. Open the automation **MooMoo: remote ring**, click the webhook trigger's ⋮ menu and enable the Nabu Casa cloud webhook. Copy that URL into `wrangler secret put HA_WEBHOOK_URL`.
5. The package expects `script.moomoo_ring` (your profile script), each bell's "Bell at centre" sensor (read only to tell online from offline) and `input_select.house_mode` (`sleep` and `away` refuse rings, `home` and `cleaning` let them through). `input_select.moomoo_bell` (created by the package) picks which bell remote rings use: `moomoo` (the C6 Zero Mini) or `moomoo_dev` (the dev board). Scripts called without a `device` follow it too.

The webhook only accepts the four profile names. The maintenance buttons (`Test quarter turn`, `Re-home`, `Play tuning`) and the tuning numbers are not referenced anywhere, so the webhook can't reach them. To add a profile, add it to `script.moomoo_ring`, to `allowed` in the package and to `PATTERNS` in [`src/env.ts`](src/env.ts).

"Last rung" on the site is the latest ring HA confirmed. Rings started inside HA, such as "Play tuning", don't count.

### HA scripts

[`home-assistant/scripts/`](home-assistant/scripts) has copies of the two UI-managed scripts the package relies on:
- [`moomoo_ring.yaml`](home-assistant/scripts/moomoo_ring.yaml): the ring profiles (swings, amplitude, speed, acceleration, pause).
- [`moomoo_chaos.yaml`](home-assistant/scripts/moomoo_chaos.yaml): chaos mode.

They live in HA's `scripts.yaml`; each file is one entry in that format, so it can be pasted back as-is, or into a script's "Edit in YAML" view without the top-level key. When you retune a profile, update the copy here too. Timing follows the bell's Ringing sensor, so there's nothing else to adjust.

### HA → backend signature

HA templates have `sha256` but no HMAC, so pushes use an envelope MAC that length extension can't forge:

```
X-MooMoo-Timestamp: <unix seconds>
X-MooMoo-Signature: sha256(secret + "." + ts + "." + sha256(body) + "." + secret)
```

The Worker hashes the exact bytes it receives, rejects timestamps more than ±5 minutes off, and accepts each signature only once. The template lives in `secrets.yaml` because it embeds the secret. See `haSignature` in [`src/lib/crypto.ts`](src/lib/crypto.ts).

### ESPHome firmware

[`esphome/moomoo.yaml`](esphome/moomoo.yaml) is the device config for the bell (an ESP32-C6 Zero Mini), kept in version control. [`esphome/moomoo-dev.yaml`](esphome/moomoo-dev.yaml) is the same firmware for the ESP32-C6-DevKitC dev board, named `moomoo-dev` so its actions (`esphome.moomoo_dev_ring`, …) don't clash. Keep the two in sync. Secrets stay in ESPHome's own `secrets.yaml` as `!secret` references. Copy `esphome/common/` next to them too: both configs include `common/ring_limits.yaml`. Flash it from the ESPHome Device Builder.

It exposes two actions to HA:
- `esphome.moomoo_ring(swings, amplitude, speed, accel, pause_ms)`: a regular ring. HA's `script.moomoo_ring` holds the named profiles. The firmware clamps every value to the hard limits in [`esphome/common/ring_limits.yaml`](esphome/common/ring_limits.yaml) (swings up to 20, amplitude up to 250, speed 100–3000, acceleration 250–30000, pause up to 1000 ms), whatever HA sends; a NaN or infinite speed or acceleration becomes the slowest setting. Both bells include that file, and the "Tuning …" sliders take their ranges from it. Changing a limit means editing that file and reflashing both bells; HA can't raise them. Profiles stay inside the limits, so the clamps only catch mistakes.
- `esphome.moomoo_chaos(duration_ms, max_amplitude)`: every swing gets a random amplitude, speed, acceleration and pause. The ranges and odds come from the "Chaos …" number sliders (amplitude min, speed min/max, acceleration min/max, pause max, jab chance, dramatic pause chance). They're read on every swing, so they can be tuned live. Slider ranges and on-device clamps (1–20 s, amplitude up to 250) are the hard limits.

The two never run at once; each refuses to start while the other is running.

Chaos is HA-only for now. `script.moomoo_chaos` picks a random 5–15 s duration and starts `timer.moomoo_cooldown` for that long, so rings from moomoo.ing are denied with "still swinging" while it runs. It is not in the package's `allowed` list or the site's `PATTERNS`.

## Deployment

Pushes to `main` deploy automatically via [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml): typecheck and tests, then remote D1 migrations, then `wrangler deploy`. Pull requests run the tests only. Changes that only touch `esphome/`, `home-assistant/` or Markdown don't trigger a deploy; those are rolled out by hand.

Migrations run before the new code goes live, so each one has to work with the code that's still deployed (add columns before using them, stop using them before dropping them).

The workflow needs a `CLOUDFLARE_API_TOKEN` secret and a `CLOUDFLARE_ACCOUNT_ID` variable. Actions are pinned to commit SHAs, and [Dependabot](.github/dependabot.yml) proposes updates weekly. Checkouts don't persist the GitHub token. Runtime secrets (`HA_WEBHOOK_URL`, `HA_INGEST_SECRET`) stay in Cloudflare and are not touched by deploys.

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

### Resetting the rings

```bash
npm run reset-rings -- --remote
```

This deletes every ring: history, reactions, stats and the terror factor all start over. Users, passkeys, settings and the audit log are kept. Add `--with-refusals` to also forget the "blocked by the barn door" entries. Without `--remote` it targets the local dev database.

Before anything is deleted, it shows what will go, prints a D1 Time Travel bookmark with the undo command (production only), and asks you to type `reset rings`. The reset itself is recorded in the audit log.

## Security notes

- The session is an opaque random token, stored hashed, in an `__Host-` cookie that is HttpOnly, Secure and SameSite=Strict. It lasts 30 days.
- Revoking access: the Barn office's Herd card lists each user's passkeys, sessions and open invites. It can delete a passkey, sign a user out everywhere, cancel invites, or **Lock out** a user (lost phone), which does all three. You can't lock yourself out or delete your own last passkey, and signing yourself out keeps your current session. Admin invites expire after 24 hours, friend invites after 7 days.
- Every cookie-authenticated mutation must carry `Origin == ORIGIN`. The API never sends CORS headers.
- Invite tokens and WebAuthn challenges are single use. Invites and sessions are stored only as SHA-256 hashes. An invite is claimed in its own statement before the credential is stored, so two racing registrations can't both succeed.
- Nothing an anonymous visitor does writes to D1. The login challenge lives in a 5-minute HMAC-signed cookie (`AUTH_COOKIE_SECRET`), not a database row. It is recorded as used only after a passkey signature verifies, which also blocks replays. `/api/auth/*` is rate limited to 20 requests per minute per IP (`AUTH_LIMITER` in `wrangler.jsonc`).
- The static assets get a strict CSP and security headers via [`public/_headers`](public/_headers). The frontend never uses `innerHTML` for data.
- Rings, setting changes and invites are written to `audit_log`, which is visible in the Barn office.
- The webhook URL alone can't ring the bell. The Worker signs every call (`pattern`, `ring_id`, `ts`, `sig`, see `ringSignature`) with `HA_RING_SECRET`, a separate secret from the one HA signs with. HA drops calls that are unsigned, more than 60 s old, or repeat the last accepted `ring_id`, and raises a persistent notification ("MooMoo: rejected webhook call") so a leaked URL gets noticed.
- Rotation: if the webhook URL leaks, generate a new `moomoo_webhook_id`, re-enable the cloudhook and update `HA_WEBHOOK_URL`. If either secret leaks, change it in both places (Worker secret and HA `secrets.yaml`).

## Later (not built)

- **Credit economy**: per-pattern credits paid for in chocolate, Jan-approved redemptions, a monthly free obnoxious ring. Removed from v1.

- **Her own MooMoo**: her ESPHome device would call the backend directly via `http_request`, authenticated like HA with a per-device secret. The backend would then ring the other bell. A `devices` table and a second webhook URL would cover it.
- **Notifications** (Telegram or email) after each ring: hook into `resolveRing`.
