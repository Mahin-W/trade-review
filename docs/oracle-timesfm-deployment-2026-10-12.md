# Oracle cleanup and TimesFM shadow deployment — 2026-10-12

## Deployed behavior

- Funded `claudetrader.service`: active, `quant_live`, TimesFM influence explicitly `0.00`, latest plan diagnostic `disabled`, current executor status `turnover_limit`.
- Observer `alpaca-quant-shadow.service`: active, GET-only, `orders_enabled: false`, TimesFM influence `0.10`.
- October 9 TimesFM signal: predicted 21-session SPY return `0.006925946200916799`, estimated round-trip cost `20` bps, overlay factor `1.0`. This is a model forecast, not an expected realized return.
- The refreshed shadow plan excluded one candidate with an invalid October 9 bar. Its current hypothetical action is blocked by the quote spread limit.

## Cleanup evidence

- No local LLM checkpoint existed on Oracle. Searches found no GGUF, SafeTensors, ONNX, or PyTorch model files. Files ending in `.pth` are Python package path metadata.
- Removed the sole Docker container and image: unused SearXNG. Docker and containerd are disabled and inactive; local port 8888 is closed.
- Purged the pip download cache, removed obsolete profile staging directories, and vacuumed 704 MiB of archived system journals.
- Root filesystem changed from 12 GiB used / 34 GiB free (26%) to 11 GiB used / 35 GiB free (23%). Rounded `df` output limits precision.
- Removed stale Docker and Ollama ordering from `claudetrader.service`.
- Kept trading environments, state, logs, and private deployment backups. Removed the inactive 297 MiB Claude CLI after verifying no running process used it; it was a CLI binary, not a local model.

## Rollback and verification

- Cleanup snapshot: `/home/ubuntu/alpaca-backups/server-cleanup-20261012T183851Z`.
- Shadow releases use atomic `current` symlinks and have pre-change unit/current-pointer backups under `/home/ubuntu/alpaca-backups`.
- Signal permissions are `0600`; model and checkpoint revisions must match exact pins. Stale, future, mismatched, insecure, or malformed signals fall back to quant-only.
- Local sanitized suite: 408 tests passed. The final staged Oracle live gate: 388 tests passed on Python 3.10. The difference is the deliberate exclusion of research-only tests and modules from the server package.

## Limits

This deployment does not establish that TimesFM adds alpha. The tested blends underperformed quant-only after costs, so the model remains shadow-only. The live turnover limit and all existing PDT, allocation, quote, pacing, sector, and position caps remain active. Neither the quant policy nor TimesFM can guarantee a positive day or beat the S&P 500.
