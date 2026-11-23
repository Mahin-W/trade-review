# Daily event-driven backtest design

## Scope

Add an offline-only simulator beside `strategy_lab.py`. It consumes the same completed-close target schedules and daily OHLCV bars, but records each next-session rebalance as explicit sell and buy events. It must never import broker, configuration, credential, model, or live-service modules.

## Execution contract

- A schedule keyed by session `t` becomes eligible on the next observed SPY session only.
- Existing positions are sold before purchases are evaluated.
- Fill price is the next session's open plus or minus configured slippage. Commission basis points, per-share fees, and minimum commission are separate.
- Filled quantity is capped by a configured fraction of that session's reported volume. Any remainder is canceled at the end of the modeled daily execution window and recorded as a partial fill.
- Purchases are reduced to available cash after all costs; borrowing and short positions are impossible.
- Fractional-share and whole-share modes, minimum notional, missing bars, invalid volume, and unaffordable orders are explicit outcomes.
- Actual holdings must have valid open and close marks. Required execution inputs fail closed rather than being filled or forward-filled.

## Limits

Daily volume is known only after the modeled execution window, so the participation cap is a capacity stress rather than a claim about an opening-auction fill. Daily bars cannot identify spread, order queue position, latency, intraday order path, or NBBO execution. Those fields are labeled absent in output metadata. The simulator improves accounting and auditability; it does not validate a strategy or predict returns.

## Verification

Tests cover next-session causality, event contents, partial fills, sell-before-buy ordering, nonnegative cash, integer shares, minimum notional, missing-volume failure, and byte-stable results from a checked-in historical fixture. Existing `strategy_lab` behavior remains unchanged.
