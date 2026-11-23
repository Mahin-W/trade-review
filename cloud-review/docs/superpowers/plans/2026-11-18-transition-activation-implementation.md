# Temporary high-turnover activation implementation

> **For agentic workers:** Use subagent-driven-development for implementation, then independent specification and code-quality review.

**Goal:** Activate the owner's explicitly requested November 18 temporary engine profile, with server-enforced noon expiry and exact individual trade approval.

**Architecture:** A single effective-policy resolver reads an operator-installed encrypted account-bound transition configuration. The base policy remains the default and activation evidence for cash-only configuration/protective obligations remains bound to the existing base activation. Current policy versions bind contexts, pending cards, approval and final dispatch. No cron is required for expiry.

**Scope:** 120% gross turnover fully released in the permitted window, 10% name/order caps, two-minute approval spacing (one-minute dispatch separation), 80% gross and 25% sector caps unchanged. Preserve the existing ten-pending review limit, three-per-run research ceiling and usage budgets for this activation; the earlier proposal's optional 32-card/research-budget expansion is deferred. This keeps the user's Claude usage limit and avoids unrelated quota/schema changes beyond the returned 120% policy value. The owner authorized activation in chat November 18; each security order still needs its own approval.

- [ ] Implement pure, strictly validated account/date/activation/expiry/inventory-bound policy selection; malformed/mismatched config never widens base limits.
- [ ] Apply effective policy consistently to draft sizing, approval and final dispatch. At expiry transition cards lose approval/dispatch authority. Never reset the spent daily ledger.
- [ ] Restrict transition exits to immutable initial inventory and current available quantities. Prevent buying original inventory symbols during this replacement profile, so new purchases cannot enter the old-position exit set. Existing broker orders/protections remain untouched.
- [ ] Preserve base activation and protection completion/reconciliation across policy changes. No automatic order submission or retries.
- [ ] Permit 120 only in the output turnover field, render the active profile and exact expiry, and verify existing research tool permissions if metadata changes.
- [ ] Test wrong account/date, before activation, exact noon and early-close boundaries, cross-expiry approval/dispatch, conservative reference equity, spent turnover carryover, name/sector/cash limits, protected positions and unchanged default behavior.
- [ ] Run full isolated release checks, install the encrypted config from a fresh read-only inventory, deploy, and verify live context/UI shows the actual temporary limits.
- [ ] Save supported Codex analysis review cards with fresh quotes, clear author attribution and no approvals/orders by the assistant. Report blocked desired exits honestly.

Do not claim full rechurn, 80% investment, fills or profits. A short remaining window, source delays, unavailable quotes and owner review can leave the transition incomplete.
