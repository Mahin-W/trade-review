# TimesFM 2.5 implementation and first frozen benchmark — 2026-10-12

## What is implemented

`quant_forecast_eval.py` now loads and runs the official Google Research TimesFM 2.5 PyTorch model. The model remains a broker-free research component. It has no credentials, broker imports, order methods, or live-order authority, and the deployment allowlists exclude its code, dependency file, and 925 MB checkpoint.

The implementation pins both mutable supply-chain boundaries:

- official source repository: `https://github.com/google-research/timesfm`;
- source release: `v2.0.2`, commit `4a6c5cdae7ac73a450843e035fbfc3ffa08e9caf`;
- checkpoint: `google/timesfm-2.5-200m-pytorch`;
- checkpoint revision: `1d952420fba87f3c6dee4f240de0f1a0fbc790e3`;
- source and weights license: Apache-2.0.

`requirements-timesfm.txt` installs the source commit into a separate environment. The runtime rejects any installed `timesfm` version other than `2.0.2`, including the current 3.x package. Model loading disables `torch.compile` for portability, uses normalized inputs and the continuous quantile head, and batches all walk-forward contexts through one loaded model.

## Evaluation correction

The earlier optional harness used a five-observation purge but requested only the test-window forecast horizon. That misaligned non-constant forecasts by five observations. The corrected evaluator forecasts `purge + test_size`, scores only the post-purge test window, and has a regression test for this exact condition.

Each timing strategy is evaluated over independent, non-overlapping 21-session test windows. A trade pays 10 basis points on entry and another 10 on exit. Reported returns compound the window factors rather than adding periodic returns. SPY buy-and-hold uses one entry and one exit over the identical completed test span.

## First real checkpoint result

Input: 941 adjusted SPY daily closes from 2023-01-03 through 2026-10-02. The frozen evaluation uses 504 initial observations, a five-observation purge, 20 complete 21-session test windows, and 10 basis points of cost per side. The comparable return window is 2025-01-14 through 2026-09-16.

| Method | Price MAE | Trades | Round-trip turnover | Gross return | Net return | Max drawdown |
|---|---:|---:|---:|---:|---:|---:|
| SPY buy-and-hold | n/a | 1 | 2 | 31.74% | 31.47% | -18.76% |
| Linear trend timing | 22.7322 | 20 | 40 | 31.88% | 26.71% | -12.35% |
| TimesFM 2.5 timing | 15.2325 | 17 | 34 | 19.29% | 15.30% | -12.35% |
| Random-walk abstention | 16.9418 | 0 | 0 | 0.00% | 0.00% | 0.00% |

TimesFM reduced price MAE by about 10.1% versus the random-walk forecast on this sample, but that forecast improvement did not become superior trading performance. Its cost-adjusted timing return trailed both SPY buy-and-hold and the simple linear timing rule. This is one asset and one frozen time range, so it does not prove the model is useless. It does prove that promoting it into the funded order path now would be unsupported.

The exact machine-readable artifact is `research_results/timesfm_2p5_spy_walk_forward_2026-10-12.json`. `research_results/timesfm_2p5_environment_2026-10-12.txt` records the installed research environment. Both artifacts are descriptive research outputs and have `live_order_authority: false`.

## Reproduce

```sh
python3.11 -m venv .venv-timesfm
.venv-timesfm/bin/python -m pip install -r requirements-timesfm.txt
.venv-timesfm/bin/python quant_forecast_eval.py \
  --data research_results/spy_daily.parquet \
  --symbol SPY \
  --output research_results/timesfm_2p5_spy_walk_forward_2026-10-12.json \
  --min-train 504 --test-size 21 --purge 5 --cost-bps 10 \
  --max-context 1024 --batch-size 4 --offline
```

Omit `--offline` only for the first free checkpoint download. No paid API, LLM, or hosted model service is used.

## Decision

TimesFM 2.5 stays installed as a reproducible research challenger. It does not alter the live quant policy, allocation, order pacing, PDT handling, or risk maintenance. Promotion would require broader point-in-time evaluation across assets and regimes, a preregistered holdout, and after-cost outperformance of the existing policy and SPY rather than forecast accuracy alone.
