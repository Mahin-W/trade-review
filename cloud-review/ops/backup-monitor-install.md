# Independent backup monitor

This monitor has notification credentials and a narrow monitoring token. It has no Alpaca credentials, broker methods, trade activation, proposal approval, or order submission capability. Its only primary-service origin is `https://trade-review.<your-subdomain>.workers.dev`.

Use Node 22 or newer with `node:sqlite`. Bundle from `cloud-review` with the repository's pinned esbuild:

```sh
./node_modules/.bin/esbuild ops/backup-monitor.mjs --bundle --platform=node --format=esm --target=node22 '--external:node:*' --outfile=/tmp/trade-review-backup-monitor.mjs
```

Install the verified Node binary at `/opt/trade-review-monitor/node` and the bundle at `/opt/trade-review-monitor/backup-monitor.mjs`. Create the dedicated `trade-review-monitor` system user and group with no interactive login. The install directory and executables should be root-owned, readable/executable by that user, and unwritable by it. Copy the accompanying service and timer into `/etc/systemd/system/`. The systemd service creates `/var/lib/trade-review-monitor` with mode 0700 for SQLite state. Keep this database across upgrades and restarts.

Create `/etc/trade-review-monitor/config.json` owned by the monitor user, mode **0600**, within a protected directory. Write secrets directly through an authorized protected channel; do not put them in shell history, source control, command arguments, or logs. JSON schema (placeholders below are not valid credentials):

```json
{
  "token": "BASE64URL_MONITOR_TOKEN_32_TO_256_CHARACTERS",
  "VAPID_PUBLIC_KEY": "EXISTING_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY": "EXISTING_PRIVATE_KEY",
  "VAPID_SUBJECT": "EXISTING_SUBJECT",
  "subscriptions": [],
  "vapidCache": []
}
```

`subscriptions` is the initial array of D1 rows with exactly `id`, `owner`, `endpoint`, `subscription` (JSON string), and `created_at` (Unix milliseconds). Each row's ID must be the SHA-256 of `owner + '\n' + endpoint`; encryption keys and the endpoint are validated. Maximum five subscriptions per owner, 100 rows total. `vapidCache` is optional and contains up to 32 rows with exactly `cache_key`, `authorization`, `issued_at`, `created_at`, `expires_at`, and `refresh_after`. Copy the initial arrays from the protected subscription endpoint if possible. Cached authorization is verified cryptographically and against the configured keys, origin, subject, timestamps and JWT expiry before import. Invalid/expired authorization does not replace a valid local copy.

The initial subscription snapshot is used only when initializing an empty database. Thereafter, polls with an authenticated valid status response and heartbeat synchronize the current subscriptions atomically, including while the primary reports an incident; corrupt or unavailable responses retain the last valid offline copy. An authoritative empty list removes unenrolled devices. A removed subscription is not restored from initial configuration on restart.

Authenticated HTTP contract (all requests use `Authorization: Bearer <token>`, reject redirects and have an eight-second total deadline):

- `GET /api/monitor/status`: direct watchdog status object. Required fields are `checkedAt` (ISO UTC milliseconds), `healthy` (boolean), and `lastCronAt` (ISO UTC milliseconds or null). Other safe watchdog fields may be included. Checked time must be within two minutes old and no more than one minute ahead. A cron success older than three minutes, or no success, is unhealthy.
- `GET /api/monitor/subscriptions`: `{ "subscriptions": [...], "vapidCache": [...] }`, with the row shapes above. This endpoint is read after any valid status response and successful heartbeat, even when the primary reports an incident.
- `POST /api/monitor/heartbeat`: body `{ "readiness": { "signingReady": true, "subscriptionCount": 1, "lastPush": null } }`, JSON success response. `signingReady` is a local cryptographic check that the configured VAPID private and public keys match. `subscriptionCount` is an integer from zero to five. `lastPush`, when present, has exactly `accepted`, `failed`, `removed` (integers zero to five), `attemptedAt` (ISO timestamp), and `deliveryConfirmed: false`. These fields establish signing/subscription readiness separately from liveness; they do not prove phone delivery. The primary accepts an empty `{}` heartbeat only for compatibility with the earlier monitor, recording liveness without claiming readiness.

Activate the units only after the owner-authorized deployment has installed the protected configuration:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now backup-monitor.timer
sudo systemctl start backup-monitor.service
sudo systemctl status backup-monitor.timer backup-monitor.service --no-pager
```

The timer runs every 60 seconds. After three consecutive failed checks, the monitor sends a problem notification using the last validated offline subscriptions. It sends a recovery notification after a healthy check. A mismatched signing key or zero usable subscriptions prevents a healthy readiness result even if the primary is reachable. The original failure timestamp, incident identity, per-device acceptance state, and exponential retry cooldown (one minute to one hour) survive restarts. Accepted devices are not retried merely because another device failed. A SQLite lease prevents overlapping instances. VAPID tokens copied from the primary are reused until the five-minute expiry margin; the primary's hourly rotation behavior is unchanged.

Logs contain only safe status codes, timestamps and counts. `lastPush.accepted` means the push service accepted the request; **device delivery is never claimed** (`deliveryConfirmed` remains false). A failed attempt retries after its durable cooldown. If the process dies after provider acceptance but before recording it, a later attempt can repeat the notification; stable incident IDs allow the device to replace its existing alert. The monitor cannot notify without a usable subscription or push service. Its heartbeat in the primary health view detects backup staleness while the primary remains reachable.

For an upgrade, preserve `/var/lib/trade-review-monitor` and the protected configuration. Build and test the new bundle, record its SHA-256, install that exact file atomically, then run the one-shot service and inspect its safe JSON status plus the primary's `backupReadiness` fields. Check the timer remains enabled. Compare the installed hash with the tested bundle. Never reset SQLite merely to clear an incident, and never copy retired broker credentials into this service. A service exit code of zero establishes process completion; verify signing readiness, device count and fresh heartbeat separately. A phone arrival requires an explicit end-to-end test and user/device confirmation.

Validation before installation:

```sh
node --test tests/backup-monitor.test.mjs tests/push-auth.test.mjs tests/push.test.mjs
```

These tests use synthetic subscriptions and intercepted transports. They never contact the real push service or broker.
