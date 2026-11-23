# Trading audit and research implementation plan

Authorized: inspect laptop bot and actual runtime, audit failures, research and backtest alternatives, implement and test improvements. Do not conflate backtest returns with promised income. School-year deadline and tolerable drawdown remain unspecified.

## Design choices

Preserve working broker reconciliation and improve its error handling instead of discarding it in a wholesale rewrite. Separate execution integrity, modeling correctness, and independent strategy evaluation. Use actual filled orders and broker equity as account truth. Keep research data, results, model fitting and shadow targets outside production caches.

Compare three approaches: repair existing LLM execution; replace trading decisions with deterministic signals and lightweight regularized ML; add a foundation forecasting model. Implement the deterministic research path and existing safety repairs first because they are reproducible, cost-free to evaluate and do not require unproven forecasts or API quotas. Foundation models remain candidates requiring their own licensed, causal evaluation.

## Tasks and verification

- Snapshot source before editing; identify service and read-only broker account/history; compare runtime hashes.
- Reproduce execution failures with mocked-broker regression tests, repair uncertainty handling, reservations, cancellations, stops and finite sizing.
- Reproduce model leakage and metric errors, repair labels/scoring and disclose survivorship limitations.
- Validate every LLM execution path at the boundary and forbid invented account sizing.
- Keep risk maintenance available when LLM credentials or model rebuilding fail; prevent concurrent local supervisors.
- Implement four preregistered signal candidates, compare against SPY and cash, next-open fills, daily equity, costs and cost stress. Separate chronological validation and holdout; persist source/data hashes and results. Never silently discard a missing held price or substitute a fabricated return.
- Produce a no-order shadow interface for the same strategy implementations. Strategy activation requires an evidenced candidate and explicit risk constraints; code implementation alone is not evidence of profitable trading.
- Run the full offline suite with mocked broker calls; inspect source changes; produce a findings/limitations report and deployment handoff. Preserve existing funded service until a concrete reviewed deployment decision.

## Limits

There is no exhaustive-vulnerability guarantee. Stop orders can slip or gap and software stops require a functioning process/feed. Current-universe historical data remain survivorship-biased. The existing stock universe cannot prove a whole-market ranking claim. No evidence yet supports a reliable income target by an unspecified school-year date.
