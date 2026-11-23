# Home Screen trade review foundation

**Goal:** Replace the unavailable Claude iOS app with an iPhone Home Screen web
app that can receive a real Web Push and record an explicit review securely.

**Scope:** This first integration slice is test-only. It has no Alpaca keys,
broker API calls, live-order route, or claim of a completed trading migration.
The user confirmed the the owner's Claude Pro account and that Safari Add to Home Screen
works. Native Claude mobile validation is superseded.

**Architecture:** Portable Cloudflare Worker, D1 durable records, single-owner
passkey authentication, static PWA, standard encrypted Web
Push. No Oracle dependency. Claude cloud research remains the intended model
runtime; its authenticated proposal connector is a subsequent integration.
The Sites hosting skill was inspected; its documented MCP identity is for
ChatGPT/Codex and does not establish the required Claude OAuth integration.
Use a directly managed Worker for this portable implementation.

**Cost boundary:** Target Cloudflare Free quotas. Do not purchase or upgrade.
No free-tier uptime guarantee. The user authorized scoped Wrangler access.
Cloudflare Access required billing details even on its free plan; the user
selected passkeys to avoid that setup. No plan upgrade was purchased.

**Progress:** The passkey/test-review foundation is deployed at
https://trade-review.<your-subdomain>.workers.dev (initial version
9e513d31-2cac-487e-8608-9d805cbe67f2). All 59 tests passed after independent
review repairs; packaged workerd and isolated D1 passed real signed fixture
enrollment/login, review persistence, replay denial, logout and new login.
Hosted anonymous APIs deny access, forged/cross-origin actions fail, private
files return404, and deployed asset hashes match local files. Hosted setup
options were checked with the real bootstrap hash without enrolling a user.
No actual iPhone passkey or push was tested, and no broker action occurred.
Research-only connector work follows this checkpoint; final status is recorded
in `2026-11-15-cloud-status.md` rather than inferred from this milestone.

## Files and responsibilities

- `cloud-review/src/worker.mjs`: routing, safe errors, authenticated actions.
- `cloud-review/src/passkeys.mjs`: enrollment, signed passkey login and sessions.
- `cloud-review/src/store.mjs`: D1 records, immutable hash and atomic decisions.
- `cloud-review/src/push.mjs`: subscription validation and bounded Web Push.
- `cloud-review/migrations/0001_review.sql`: schema with uniqueness constraints.
- `cloud-review/public/`: mobile UI, manifest, icons and service worker.
- `cloud-review/tests/`: authorization, CSRF, expiry, replay/race, push failures.
- `cloud-review/scripts/preview.mjs`: loopback-only test preview with synthetic
  identity and in-memory SQLite; never bundled or deployed as the Worker.
- `cloud-review/README.md`: verified setup, deployment and remaining gates.

## Execution steps

1. Write security/behavior tests before implementing the backend; use SQLite
   to exercise the SQL rather than replacing atomic updates with fake objects.
2. Implement test proposals only; reject missing/invalid identity, cross-origin
   writes, malformed bodies and unsupported methods. Bind every record to the
   authenticated owner. Review is authenticated POST with the unchanged hash.
3. Accept a proposal at most once and only before its 15-minute deadline.
   Approval updates durable review state but submits zero broker orders.
4. Implement an iPhone-friendly page with enable notifications, send test,
   create test proposal, review, approve, decline, and explicit status/error
   states. Opening a notification only navigates; it cannot approve.
5. Allow only known HTTPS push-service endpoints, validate subscription keys,
   bound payloads/timeouts, reject redirects, remove 404/410 subscriptions,
   and distinguish push service acceptance from device delivery.
6. Verify tests, package build, mobile-sized browser workflow and service
   worker click routing. Show the result honestly as a test foundation.
7. Once hosting login is available, configure passkeys and secrets, deploy to
   the free plan, then let the user enroll their iPhone. No phone delivery
   claim until confirmed on that device.
8. Connect Claude through a separately authenticated proposal-only connector;
   preserve the execution contract from the parent design before broker work.

## Required tests

Missing/forged/replayed/expired passkeys and cookies; missing configuration; GET approvals;
cross-origin POST; payload size limits; wrong proposal hash; late approval;
simultaneous decisions; duplicate request; wrong owner; malicious push URL;
invalid keys; push timeout; push rejection; expired subscription; no broker
route even after approval. Local UI must show failures and server state rather
than optimistic success.

## Evidence references

- https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
- https://simplewebauthn.dev/docs/packages/server
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://github.com/block65/webcrypto-web-push/tree/master/packages/web-push
