# TimesFM Quant Overlay and Oracle Cleanup Design

## Goal

Add a tightly bounded TimesFM 2.5 market-regime input without giving a model order authority, validate it in the GET-only shadow runtime, and remove unused Oracle workloads that consume memory or disk.

## Evidence and decision

The existing deterministic quant policy remains the portfolio selector and risk core. On the frozen SPY walk-forward comparison, every tested nonzero TimesFM blend underperformed the quant-only gate after costs: quant-only returned 20.5443%, while 10%, 20%, 30%, 50%, and 100% influence returned 19.5691%, 18.5993%, 17.6348%, 15.7216%, and 11.0302%. Turnover rose and drawdown did not improve enough to compensate. Therefore funded influence is zero. A 10% blend may run only in shadow so later evidence can be collected without orders.

## Signal boundary

TimesFM runs on the Mac in its isolated research environment. The Oracle server never installs PyTorch, the TimesFM checkpoint, or an LLM. The Mac produces a small JSON artifact for SPY with the exact source and checkpoint revisions, source-data fingerprint, completed-session date, generation timestamp, 21-session horizon, predicted return, and `live_order_authority: false`.

The server accepts only a regular, non-symlink JSON file owned by the service user, no larger than 16 KiB, and not readable or writable by group or world. The artifact must use the pinned TimesFM 2.5 package and checkpoint revisions, match the quant plan's exact completed session, be no more than seven days old, not be future-dated, contain finite bounded numbers, and carry no order authority. Missing, invalid, stale, insecure, or mismatched artifacts fail closed to the original quant plan.

## Portfolio behavior

The overlay never selects securities and never increases risk. In risk-on conditions, a positive forecast leaves the quant weights unchanged. A forecast that does not clear estimated round-trip costs scales every quant weight proportionally by `1 - influence`; the removed weight becomes cash. Risk-off plans remain all cash. The existing 80% gross cap, 5% name cap, 25% sector cap, turnover limit, PDT protections, execution pacing, quote validation, and monthly target freeze remain authoritative.

`QUANT_TIMESFM_INFLUENCE` is bounded to 0 through 0.30 and defaults to 0. The live service uses 0. The shadow unit uses 0.10. Diagnostics record whether the overlay was disabled, applied, or rejected with quant-only fallback.

## Oracle cleanup

Before changing the host, create a mode-700 rollback directory containing sanitized service and container metadata, the SearXNG configuration archive, and before-state resource snapshots. Stop and remove the unused SearXNG container and image, disable Docker and containerd when no other containers exist, purge the pip download cache, trim the system journal, and remove obsolete profile staging directories. Keep both trading environments, all trading state, logs, backups, credentials, and the inactive Claude CLI. Remove stale Docker/Ollama ordering from the live service unit, then reload systemd.

## Verification

Unit tests cover valid positive and negative forecasts, risk-off preservation, zero influence, all artifact validation failures, proportional limits, generator provenance, release allowlisting, and service integration. Run the focused tests and full suite before deployment. After deployment, verify the live service remains active with influence zero, the shadow service is active and GET-only with 10% influence, Docker/SearXNG are absent, port 8888 is closed, and resource usage improved. No return or profit is guaranteed.
