# Current setup — November 16, 2026

**Owner activation and Claude trade-draft access are complete.** Both were verified in D1. At **2026-11-17 00:59 UTC / November 16, 19:59 Eastern**, a real Claude UI call read enabled account context with 29 positions and `canExecute: false`. Do not repeat activation or enroll another passkey.

Existing live Alpaca keys are encrypted Cloudflare secrets; no paper keys are needed. The real account has 1× maximum buying power and no short selling. The owner passkey and Home Screen app are enrolled, and the user previously confirmed a Cloudflare-sent test notification arrived.

The old local/Oracle trading writers are retired and archived. All 29 observed holdings are in the verified trading universe. Two existing protective orders remain untouched. No real order was placed or canceled as a verification test.

## Next time you open the phone

1. Open **Trade Review** from its Home Screen icon. If needed, use [the direct app address](https://trade-review.<your-subdomain>.workers.dev/index.html?phone=1) and sign in with the existing passkey.
2. Refresh the inbox and account view. Check timestamps and unavailable/blocked states. The monitoring backend and both heartbeats are verified. Check the displayed operational state; an absent or stale check is not a success.
3. Review each trade’s exact symbol, side, quantity, limit, rationale, evidence deadline and risk. **Approve & send to Alpaca** attempts that saved order once if its fresh checks pass. **Decline** sends no order.
4. Check the result. Acceptance is not a fill. **UNKNOWN** retains its reservation and is checked by lookup; do not assume it failed and duplicate the order manually.

Silence, alerts, sign-in, research and refresh do not approve trades. Reloading never resumes an approved trade. Reviews expire. The new proof controls allow two minutes to create a proposal from captured context, at most 30 minutes from capture for review/execution of new live cards; older cards retain their saved deadlines, and fresh 10-second quote checks immediately before submission.

The 20% daily gross-turnover ceiling, gradual release and 2% per-order limit remain. Sales and purchases both consume the allowance, so transitioning the portfolio can take multiple sessions. An app order cannot interfere with the two existing protective orders. No strategy or model promises green days or S&P 500 outperformance.

## Verified deployment and alert boundary

Worker `1ac5ec53-a5b9-47b5-9384-0479e4549018` is deployed with migrations through 0012 applied. All 413 unit tests, the full native runtime suite and hosted asset/auth/private-file/MCP checks passed. At 2026-11-17T01:32:04.923Z, primary health and both primary/backup heartbeats were verified. Oracle runs as a separate restricted user; its timer is enabled/active and its last check succeeded. The hosted market-data check correctly labeled its after-hours quote stale; it does not establish fresh tradable quotes or a real fill. The seven saved research schedules now use **Opus 5.5 at 09:00 Eastern** and **Sonnet 5.5 at 10:00–15:00**, weekdays, with shorter prompts and smaller research budgets; the saved 15:00 Sonnet selection was reopened and verified. Queues and usage limits can delay research.

Claude’s connector settings show nine tools individually set to Always allow. A fresh Sonnet 5.5 Manual diagnostic successfully called policy, run start, compact SPY data, account context and completion. One repeated context-permission prompt was explicitly set to Always allow. The stored market-closed completion was independently verified at 2026-11-17T01:16:19.578Z, with no report, proposal or order created. Live trades still need your exact phone approval. The first actual timed run with the revised prompts remains unverified; this diagnostic was not a scheduled research run.

Monitoring is configured to alert on meaningful failures and recovery. A direct generic Oracle test returned 1 accepted, 0 failed and 0 removed, and you explicitly confirmed it arrived on your phone. No outage was forced. That confirms this test’s delivery; provider acceptance alone never proves delivery of future alerts. Keep notifications allowed in your Focus modes and check the inbox if an alert is absent.

Updates belong in [INTEGRATION-CHECK.md](INTEGRATION-CHECK.md). The older private `.local/START-HERE.html` contains first-enrollment material, not this current checklist; keep its setup code private.

The hourly prompts now allow up to three distinct ranked review candidates within the same research budget. They are options, not guaranteed fills: each needs a separate approval before expiry and must pass unchanged cash, exposure, turnover and spacing checks. More than one order per hour is possible; an isolated test verifies two approvals 11 minutes apart after the first order fills. Reopen the Home Screen app once to load the updated notification component labels. Outage/recovery monitoring runs on Cloudflare with an independent Oracle backup; device delivery is not guaranteed during provider outages or when offline.

New live trade reviews now last at most 30 minutes from captured context. Verified against production at 2026-11-17T01:46:10.014Z. Existing cards keep their original saved deadlines; reopening does not extend them. Final submission still requires fresh account data and a quote no older than 10 seconds.
