# Workflow failure audit — November 17, 2026

Status: the application repairs below passed the integrated suite and are deployed. The actual 10 AM research run failed its source-coverage check; that incident remains visible. This is a follow-up to `REPAIR-STATUS-2026-11-17.md`, not a claim that every possible failure has been eliminated. No real order was used as a test.

## Actual incident and recovery

At 09:28 Eastern, the 09:06 Claude scheduled session reported that it could not find Trade Review tools. The connector was enabled in that session, and its nine research/draft permissions still showed Always allow. Hosted authenticated discovery succeeded. Therefore an unavailable server or a permission reset was not established as the cause; the failure was specific to Claude's tool availability in that session.

Refreshing the connector's tools list and starting a new run of the existing 9 AM schedule restored access. The server recorded the scheduled slot starting at 09:31:37 and completing at 09:32:49 as `report_created`. It was late, after the opening bell. The missing-research incident resolved at 09:33:32. A push service accepted the notification, but there is no automatic proof that the phone displayed it. The manual recovery does not prove that subsequent automatic sessions will work.

The automatic 10 AM task ran at 10:03. Unlike the earlier session, it found the connector and completed the policy/start/market-data/terminal-receipt workflow without a permission prompt. It recorded `FAILED / SOURCE_UNAVAILABLE` at 10:03:51. Its two searches and three source opens did not establish current primary-source coverage; it saved no report or trade cards. An operational incident appeared at 10:05:31 and one push service accepted its alert. This verifies detection of an actual failed run, not successful investment research or physical alert delivery. The run preceded deployment of today's final application patch.

The final 10:15:57 read-only check found an active, unblocked broker with 1× maximum buying power and no shorting; no short exposure; two existing native orders; no open app orders; current main cron (10:15:31) and Oracle signing/subscription readiness (10:15:54). The research incident remained unresolved, so aggregate health correctly returned false. These are timestamped observations, not continuing guarantees.

## Reproduced failures and repairs

| ID | Failure and consequence | Tested and deployed repair |
|---|---|---|
| W01 | A missing 9 AM run was invisible until the 09:25 completion deadline. A synthetic 09:10 check incorrectly remained healthy. | Separate start deadline at scheduled time plus ten minutes. Preserve calendar, installation grace and completion deadlines. Explicit failed runs must be observable before completion deadline. |
| W02 | A still-unresolved health alert expired after six hours. Later phone enrollment or push recovery could not deliver that generation. | Renew only the current unresolved health event, with bounded retry timing and preserved per-device acceptance receipts. Expired trade cards remain expired. |
| W03 | Fresh empty Oracle heartbeats could mask old signing/subscription readiness. | Check readiness age independently of heartbeat liveness. Empty legacy heartbeats cannot prove readiness. |
| W04 | A local phone subscription could look ready after the server lost its registration or the application's signing key changed. | On authenticated Home Screen refresh, reconcile an existing granted subscription at most once per minute. Validate its application key; require explicit reconnect for a mismatch. No silent permission request or new subscription. Save failure disables the ready claim. |
| W05 | The phone selected the newest successful component observation, hiding an older unresolved failure for another subject. | Prefer failed observations within each component. Show actionable, finite recovery instructions for research, notifications, uncertain orders and protective coverage. |
| W06 | A fresh status GET could display old cached account-readiness flags as current. | Require the readiness record's own valid timestamp within three minutes; otherwise state that configuration was not recently verified. |
| W07 | A database failure in `get_research_policy` could leak the raw error through the MCP tool result. | Sanitize the failure and record a bounded operational diagnostic, without exposing database messages. |
| W08 | Authenticated malformed protocol/tool arguments could fail before a run existed while only protocol success was recorded. | Record finite input-rejection diagnostics and recover them on a valid call. Keep input failures distinct from backend outages and routine policy denials. Preserve the nine tool names, schemas and descriptions. |
| W09 | An outage event could complete after all registered devices were removed, even though no device ever accepted it. A new device arriving within the six-hour window missed the alert. | Keep an unresolved, unannounced health event eligible for bounded retry and device enrollment. Removal is not acceptance. |
| W10 | Five historical delivery records could occupy the recipient query and starve a replacement phone. | Hydrate only current owner subscriptions while preserving prior acceptance history. |
| W11 | A complete requested-stock response could permit `no_material_change` even when SPY benchmark data was unavailable. | Require benchmark identity, fresh quote and complete history before storing complete market evidence. |
| W12 | Building the private tool set made public research depend on the private opt-in table lookup. | Skip private-tool construction only for authenticated exact-name public tool calls; discovery and private calls keep the existing authorization and fail-closed behavior. |
| W13 | The actual 10 AM model interpreted the review interval as requiring a newly published article inside that hour, although neither the backend nor existing date rules required that. Its source selection also exhausted the budget on mostly older secondary material. | Clarify coverage versus publication/access dates and prioritize current official release lists, filing indexes and calendars. Saved and verified in all seven Claude schedules. Existing quotas and evidence requirements remain unchanged; old articles, stale listings, empty results and unsupported catalysts cannot establish coverage. Future model adherence remains unproven. |

Each new regression is first exercised against the failing behavior, then rerun against the repair. Failed-test logs remain private under `.local`.

Review of the repairs also caught two introduced edge cases before release: readiness labels needed to expire on a clock tick even while refresh was busy, and MCP response inspection needed to stop at a terminal SSE result with a cleared wall-time deadline. Both have focused regression tests. Inspection uncertainty never records a fabricated success.

The 10 AM failure was not erased or relabeled: even without the mistaken publication rule, that run did not establish sufficient primary evidence. No additional run was started to exceed its budget. All seven saved prompts were read back and matched the canonical local instructions apart from display whitespace; the 9 AM Opus and 10 AM–3 PM Sonnet schedule settings and approval boundaries were preserved.

## Request-budget headroom

The full Worker approval fixture originally made 56 combined database/external calls. This was a failure of the audit's conservative combined budget, **not a reproduced production quota rejection**: Cloudflare applies distinct service limits. The repair batches compatible database reads while preserving approval, freshness, cash, coverage and immutable-content checks. The tests also count database and external calls separately.

| Complete synthetic Worker workflow | Combined calls after repair |
|---|---:|
| Private trade context | 24 |
| Create an unapproved proposal | 26 |
| Protected buy accepted, refused or uncertain | 41 |
| Covered sell | 40 |
| Stale-quote rejection | 39, no order POST |

The protected-buy fixture uses 26 database operations, 14 broker GETs and one intercepted order POST. The lower count supplies headroom; it is not evidence of unlimited capacity. Quota references: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

## Additional boundaries reviewed

- **Approval and broker execution:** immutable reviewed content; explicit owner decision; atomic account claim; stable broker client ID; one submission; uncertain outcomes retain reservations and recover by lookup. A timeout or a single 404 is not authority to resubmit. This agrees with [Alpaca's order-timeout guidance](https://docs.alpaca.markets/us/v1.1/docs/working-with-orders).
- **Freshness and cash:** context expiry; fresh approval; market/account/asset checks; quote/snapshot deadline immediately before dispatch; exact decimal quantities; no borrowing or short positions; account changes between reads stop submission.
- **Partial fills and protection:** exact approved stop terms; confirmed whole-share fill ranges; durable child claims and dispatch fence; account lease; parent-fill correction check; bounded fair reconciliation. Missing or inconsistent protection blocks new purchases. Unknown outcomes cannot create replacement stops.
- **Authentication:** signed passkey ceremonies, one-use challenges, expiry, origin checks, bounded attempts/sessions, generation fencing, recovery-code consumption, concurrent logout/revocation and recovery rollback.
- **Research and privacy:** bounded budgets and run leases, intended scheduled slot, durable receipts, public research before private account context, no broker execution tool, untrusted retrieved content, explicit source-verification limits.
- **Operations:** bounded cron work, database migrations and release gate, notification outbox, independent Oracle liveness/readiness, incident recovery, phone foreground reconnect, dependency advisories.

The root's focused broker/protection/authentication/UI suite passed 220 tests before final integration. `npm audit` reported zero known advisories across the installed dependency graph at 09:44–09:45 Eastern. That result is not proof of absence of vulnerabilities.

The Cloudflare dashboard before this deployment showed zero Worker errors in its last-24-hour summary, about 4 ms CPU time, and roughly 187,000 D1 rows read / 22,000 rows written. These are displayed aggregate historical metrics, not worst-case measurements or a guarantee of future quota headroom. The free plan remains selected; no paid upgrade was made.

## Limits that cannot honestly be removed by this patch

1. Claude can fail to attach tools, delay a scheduled run, exhaust subscription usage, or require permissions. This service can detect missing receipts; it has no supported authority to repair Claude's internal scheduler/tool catalog. A manual rerun is a recovery, not a permanent fix for that external failure.
2. Apple accepting a push is not a device-delivery receipt. Focus mode, revoked permission, connectivity and simultaneous provider/monitor outages can prevent an alert from being seen. Oracle provides independence from Cloudflare, but both delivery paths still depend on push infrastructure and the phone.
3. Research is hourly, not continuous market surveillance. Source contents, model-reported access times and market reasoning are not independently proven by storing a URL. LLM judgment can be wrong. No audit or test establishes profitable picks or outperformance.
4. Entry and protective stop submission are separate. Fills can be temporarily unprotected, fractional partial fills cannot receive whole-share stops, and failed/ambiguous placement requires reconciliation. Stops do not guarantee price, fills or overnight coverage. Broker expiry and corporate-action behavior still apply; see [Alpaca's order documentation](https://docs.alpaca.markets/us/docs/orders-at-alpaca).
5. External broker/cloud/network downtime, rate limits, database corruption and quota changes remain possible. Safe refusal can miss opportunities. An uncertain external result deliberately blocks action rather than inventing certainty.
6. Restoring an old database can lose evidence of an order that already reached Alpaca. There is no automatic same-schema disaster-restore safety guarantee. Follow `RELEASE-RECOVERY.md`, preserve the journal and reconcile all affected broker activity before enabling writes.
7. Automated tests use synthetic brokers and intercepted push services. Production checks in this audit are read-only, except deploying tested code and the explicitly requested research recovery. No real-money test order proves live fill behavior.

## Final release verification

- **575 unit tests passed**, zero failures, plus all four native Cloudflare runtime suites: passkeys/research protocols; encrypted push; live approval/reconciliation/protective stops; scheduled watchdog and failure/recovery behavior. This includes the final source-timing prompt clarification. One local rerun initially could not bind a loopback port under the sandbox; the authorized isolated runtime rerun passed.
- Exact final release verified at **15:14:32 UTC / 10:14:32 Eastern**, digest `2debfa10e6bb520f75fd145b5f8718a720ecaf84c869ab389a4f7a80d7caef9f`.
- Final Worker version **`b0d9566a-4819-4c17-8c8b-b54ea56ae719`** deployed with the existing one-minute main and two-minute protection schedules. This supersedes today's earlier `5f84db65-a767-4e64-b3ab-9e2222ac98d7` release after the prompt clarification and its regression test. No schema migration, risk-limit increase or billing upgrade was performed.
- Hosted checks passed for exact assets, unauthenticated/private API denial, cross-origin denial, private-file absence, and both supported MCP protocol generations.
- Authenticated discovery still exposes exactly nine research/draft tools. Metadata hash before and after deployment is identical: `67e04ddc57a76a31652e39ff6fdc147c1fe8d90d234494b1d80f4f22d1a2c595`. No approval or order-execution tool was added.
- Oracle's existing monitor timer is enabled and active; its last inspected service invocation succeeded. The retired `claudetrader.service` remains masked and inactive. The installed monitor bundle is unchanged by this patch.
- A private predeployment D1 export and Time Travel bookmark were recorded. No database restore or live outage was forced.
- Live broker reads and actual research receipts were checked. **Zero real-money test orders** were submitted; synthetic broker tests do not establish real fill behavior.
