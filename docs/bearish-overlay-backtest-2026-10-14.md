# Cash-Only Bearish Overlay Backtest — 2026-10-14

## Verdict

None of the four bearish overlays passed the predeclared evidence gates. No options, inverse-ETF, stock-short, or borrowing feature should be promoted into the funded bot from this study. The production recommendation remains quant-only.

This result does not prove the quant strategy will be profitable. It says the tested bearish additions made the historical comparison worse or could not be evaluated reliably at the live account size.

## Evaluation boundary

- Window: 2025-01-02 through 2026-10-12, 445 US-equity sessions.
- The copied production quant cache extended through 2026-10-13, but October 13 was excluded because 54 symbols had materially inconsistent adjusted OHLC relationships. The largest high-versus-open error was $2.76, so these were not treated as floating-point noise.
- Equity universe: current-survivor production universe with current sector classifications. This creates survivorship and classification bias.
- Quant fills: next-session open with 5 bps and 20 bps cost sensitivities.
- Option fills: purchase at the daily high and sale at the daily low. This is a conservative bar assumption, not a reconstructed executable bid/ask.
- Option source: Alpaca inactive SPY put inventory and historical daily option bars, labeled indicative. Alpaca returned no inactive SPY contracts for the requested February-March 2024 window, so the usable triggered trades began in March 2025.
- Inverse-ETF source: adjusted daily yfinance bars for SH and PSQ. The tested allocation was 2% of portfolio equity and was funded from cash.
- Live-scale reference capital: $2,727.90. A normalized $10,000 run exposed the effect of one-contract granularity.
- No run had broker order authority.

## Headline results at 20 bps equity cost

| Strategy | Capital | Total return | CAGR | Max drawdown | Sharpe | Sortino | Completed overlay trades | Result |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Quant-only | Either | 38.97% | 20.49% | -19.55% | 0.916 | 1.306 | n/a | Baseline |
| Transition put | $2,727.90 | unavailable | unavailable | unavailable | unavailable | unavailable | 0 | Invalid: missing held-option bar |
| Confirmed risk-off put | $2,727.90 | unavailable | unavailable | unavailable | unavailable | unavailable | 0 | Invalid: missing held-option bar |
| SH overlay | $2,727.90 | 38.76% | 20.38% | -19.55% | 0.910 | 1.298 | 3 | Failed |
| PSQ overlay | $2,727.90 | 38.68% | 20.34% | -19.55% | 0.909 | 1.295 | 3 | Failed |
| Transition put | $10,000 | 34.84% | 18.44% | -25.21% | 0.672 | 0.949 | 3 | Failed |
| Confirmed risk-off put | $10,000 | 33.14% | 17.60% | -26.66% | 0.649 | 0.916 | 4 | Failed |

Both inverse-ETF rules had a 0% win rate across their three completed risk-off episodes. SH reduced total return by 0.21 percentage points at 20 bps; PSQ reduced it by 0.29 points. Neither improved maximum drawdown, and both reduced Sharpe and Sortino ratios.

At $10,000, the transition-put rule spent $563 of premium across three completed trades and reduced total return by 4.13 percentage points. The confirmed rule spent $737 across four completed trades and reduced total return by 5.83 points. Both made maximum drawdown materially worse, and both had a 0% option-trade win rate under the conservative fill convention.

## Five-basis-point sensitivity

| Strategy | Capital | Total return | Max drawdown | Sharpe | Sortino | Completed trades |
|---|---:|---:|---:|---:|---:|---:|
| Quant-only | Either | 41.92% | -19.39% | 0.967 | 1.381 | n/a |
| SH overlay | $2,727.90 | 41.73% | -19.39% | 0.959 | 1.369 | 3 |
| PSQ overlay | $2,727.90 | 41.64% | -19.39% | 0.957 | 1.367 | 3 |
| Transition put | $10,000 | 37.79% | -25.03% | 0.708 | 0.999 | 3 |
| Confirmed risk-off put | $10,000 | 36.09% | -26.48% | 0.684 | 0.966 | 4 |

Lower equity costs did not change any gate verdict.

## S&P 500 context

Over the same dates, a 100% SPY buy-and-hold replay returned 34.34% at 20 bps, with an 18.20% CAGR, -18.76% maximum drawdown, and 1.071 Sharpe ratio. Quant-only returned more in this retrospective window, but it had a worse maximum drawdown and lower Sharpe ratio. The result is not proof that the quant policy has a persistent edge because the equity universe is a current-survivor universe and the strategy was selected after inspecting overlapping historical data.

An 80% SPY allocation returned 27.49% at 20 bps with -15.12% maximum drawdown. Its lower return and drawdown reflect its lower exposure.

## Why the live-scale put study was invalid

The 2% ceiling allowed roughly $55 of aggregate premium. On the first signal, SPY closed at $549.78. The only selected contract within the ceiling was a $365-strike put costing $0.45 per share, or $45 per contract. That contract had no historical daily trade bar on 2025-03-17 while it was held.

The evaluator did not forward-fill the previous price, substitute intrinsic value, or invent a quote. It stopped both live-scale put candidates as invalid. This is also a practical warning: at the current account size, the 2% cap pushes SPY option selection toward extremely far out-of-the-money, sparsely traded contracts.

## Gate outcomes

The required gates were higher net return, no worse maximum drawdown, no worse Sharpe and Sortino ratios, at least five completed trades, and no data/accounting invariant failure.

- Transition put: failed return, drawdown, Sharpe, Sortino, and minimum-trade gates at $10,000; invalid at live scale.
- Confirmed risk-off put: failed return, drawdown, Sharpe, Sortino, and minimum-trade gates at $10,000; invalid at live scale.
- SH: failed return, Sharpe, Sortino, and minimum-trade gates.
- PSQ: failed return, Sharpe, Sortino, and minimum-trade gates.

## Limitations

- The option evidence covers only three risk-off transitions and four completed normalized option trades. That is insufficient for a reliable options-strategy conclusion across market regimes.
- Historical daily option bars omit non-trading days and cannot reconstruct historical executable spreads. The conservative high/low convention is intentionally unfavorable but still not an NBBO replay.
- Per-contract and regulatory option fees were not modeled. Adding positive fees would make the already-failing put results worse.
- The quant replay omits production pacing, turnover limits, partial fills, protective stops, and taxes.
- The quant baseline uses a current-survivor universe and current sectors.
- A backtest does not guarantee future returns or safety.

## Artifacts

- Live scale, 20 bps: `research_results/bearish_overlay_2026-10-14-20bps/`
- Live scale, 5 bps: `research_results/bearish_overlay_2026-10-14-5bps/`
- Normalized $10,000, 20 bps: `research_results/bearish_overlay_2026-10-14-10000-20bps/`
- Normalized $10,000, 5 bps: `research_results/bearish_overlay_2026-10-14-10000-5bps/`
- Input manifest and hashes: `research_results/bearish_overlay_inputs_2026-10-14/manifest.json`

Saved curve metrics were independently recomputed from the CSV artifacts. Total returns and maximum drawdowns matched the stored metrics to an absolute tolerance of `1e-12`.
