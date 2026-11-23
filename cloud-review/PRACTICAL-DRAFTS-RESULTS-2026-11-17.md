# Practical trade drafts — deployed November 17, 2026

## Behavior

- Research now evaluates supported price-action, 1/5/20-day returns, SPY-relative and eligible ETF setups. Fresh news, exhaustive fundamentals and a fully verified opposing thesis are not prerequisites. A supported rationale and plausible failure condition remain necessary.
- Optional failed source opens may be disclosed in a supported report. Missing essential evidence still blocks the affected claim or card. Owner reports show limited coverage and model-reported verification labels; immutable report hashes and replay rules are unchanged.
- Per-order pacing rises from 2% to 5% of the conservative daily reference equity. At 9:45 AM Eastern, 2% of reference equity is released; the remaining 18% releases gradually through the permitted session window. Total daily turnover stays capped at 20%, with prior spending deducted.
- Public research policy now exposes the exact server-owned eligible ticker list before candidate selection. All seven prompts require that check. The allowlist itself was not broadened.
- Exact phone approval, cash-only execution, existing concentration/exposure limits, fresh execution quotes, submission spacing and approved protective stops remain enforced.

## Verification

- Final release: 590 unit tests passed, zero failed; four isolated native Worker/D1 runtime checks passed. Test broker calls were intercepted; no test order was submitted.
- Production Worker version: `650acb3a-745d-4a0e-a4e2-0c025ca9a002`.
- Production checks passed for exact deployed browser asset hashes, authenticated routes, private-file denial, both MCP protocol modes and exact public-universe parity with the execution policy.
- Nine-tool metadata hash remains `67e04ddc57a76a31652e39ff6fdc147c1fe8d90d234494b1d80f4f22d1a2c595`; no approval or execution tool was added.
- All seven scheduled prompts were saved and read back against their local source. The installed native research skill is version 3; its source matches `REVISED-NATIVE-SKILL.md` apart from rendered blank-line whitespace. Native skill upload adds instructions only and no connectors.
- The noon schedule was visibly active with its next run shown as November 17 at 12:00 PM Eastern. This is a scheduled time, not proof the future run will succeed.

## Live validation and limitations

One bounded Sonnet manual review saved report `1d4379bf-c54a-4e74-876d-da12ba5a001f`, then requested XLE/XLB account context. Those symbols are absent from the execution allowlist, so the request was rejected with `INVALID_CONTEXT_SYMBOLS`; no pending cards were created. That observed failure prompted the eligibility-first fix above. The final fix was verified by tests and live read-only policy checks, without another model run.

The 11 AM scheduled run independently completed with report `c4adff58-12a8-437e-9c79-7767b8e3edd5`. A final read-only D1 query at approximately 11:37 AM Eastern found no trade intents. Thus this deployment is not evidence of a successful live order or improved returns. The prior context-rejection incident remains a historical/current monitor observation until a subsequent successful context request resolves it; no incident history was erased. Push acceptance does not prove phone delivery.

Local verification receipts and screenshots are under `.local/practical-*`. The completed Claude validation chat was moved into the existing Trade Review section. There is no Git metadata in this checkout, so no Git commit or push was performed.
