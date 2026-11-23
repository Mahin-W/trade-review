# Trading integrity and low-turnover repair

Authorized scope: repair the September 18 audit findings, reduce unnecessary turnover, and research no-extra-cost LLMs. Preserve cash-only operation, disabled crypto and macro sleeves, and the three-month benchmark objective. Do not liquidate or reset the portfolio for testing.

## Design

- Run broker reconciliation and risk maintenance independently of strategy cadence. Reserve pending purchases against cash; use actual fills and positions as truth. Handle cancellation, failed exits, fractional holdings and legacy stop settings explicitly.
- Review all holdings once per market day, including ETFs and winners. HOLD and invalid/no model response never authorize a purchase. Ordinary thesis exits require confirmation on separate trading days. Risk exits remain independent. No sales solely to rotate, meet sector counts, or normalize weights.
- Separate relative model probabilities from unbounded ranking scores. Validate LLM JSON, fail closed, and respect shared provider cooldowns. Free-only OpenRouter routing must refuse paid model IDs.
- Normalize proposed targets to the available portfolio budget; fill only explicitly approved vacancies using cash. Record actual positions, not proposed purchases. Do not reset the rebalance marker on deployment.
- Fix fundamental reporting periods and momentum math; reject stale rankings for new risk. Correct executable backtest timing and metrics, clearly retaining its limited model-only scope.
- Version learning data: exact session entry/exit, immutable horizons, no legacy or overlapping evidence treated as independent proof. Quality/analyst weights remain honestly unmeasured.

## Implementation and verification

1. Execution: market.py and mocked broker regression tests (pending purchases, failed exits, partial coverage, stop replacement).
2. Portfolio: rebalance.py and tests for explicit BUY, daily review, two-day thesis confirmation, normalized cash allocation and actual ownership.
3. Data/model: data.py/features.py/model.py/backtest.py and synthetic tests for deterministic periods, momentum, stale dates, benchmark and drawdown.
4. Learning: learning.py/adaptive.py and calendar/price mocks; version migration never retroactively labels unverified history as accurate.
5. Integration: main.py/config.py/agent.py and tests for independent risk wiring, invalid JSON, shared persistent budgets and free-only model guard.
6. Run combined tests, inspect changes, independent code review. Research official provider documentation and test zero-price models with synthetic decision cases only; do not claim predictive superiority from smoke tests.
7. Back up server code/state, deploy code only (never overwrite credentials or live cache), reconcile state, rebuild incompatible model data safely, restart, verify live logs, orders and risk coverage. No forced rebalance.

## Limits

Stop orders do not guarantee execution prices. Correct behavior is not proof of profitable predictions. Full historical LLM-strategy validation needs archived point-in-time inputs and is outside claims made by the model-only backtest.
