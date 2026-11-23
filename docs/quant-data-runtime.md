# Isolated quant price runtime

`quant_data.load_plan(as_of, root, source_dir=None)` returns the deterministic
`quant_policy.build_policy` result plus requested-universe coverage and source
provenance. The caller must select a **completed exchange session**. The loader
does not infer market close, advance dates, place orders, or fill missing bars.

## Inputs and selection

- With `source_dir`, the static requested stock list comes from its
  `universe.json` (`{"tickers": [...]}`). Its optional `sectors.json` is a plain
  symbol-to-sector mapping. Missing sectors use the policy's shared `UNKNOWN`
  sector bucket and its 25% cap.
- Without `source_dir`, those files come from `root`, or the prior copies in
  `root/prices`. A first run needs an explicit universe; it does not discover or
  silently shrink one.
- Shared `prices_daily.parquet` is read with date predicate pushdown from
  `as_of - 400 calendar days` through `as_of`, requesting only OHLCV, date, and
  symbol columns. Shared source files are never changed.
- Shared stocks are eligible only when valid bars on the **exact requested
  session** cover at least 90% of the requested stock list. Completely absent
  symbols stay in that denominator. Prices and volume must be positive and
  finite, with the policy's OHLC consistency checks and rounding tolerance.
- If shared prices fail validation, the loader tries its isolated equities
  cache, then requests adjusted public Yahoo daily bars for the original stock
  universe. Each refresh requests 450 calendar days.
- SPY is fetched separately into the isolated cache, with a 400-calendar-day
  request. Every accepted plan requires 200 valid SPY sessions and an exact
  `as_of` SPY bar. The policy separately validates proposed holdings' history.

`validate_and_build(prices, tickers, as_of, sectors=None)` exposes the same
requested-universe boundary for other readers. Missing or invalid latest symbols
and short histories are reported explicitly. A successful plan may have up to
10% unavailable requested stocks; that is the explicit coverage threshold, not
an assertion that all requested data arrived.

## Download and cache bounds

Public downloads use at most 25 symbols per batch, two download threads, a
15-second **per-request** timeout, at most two attempts per empty/failed batch,
a two-second retry delay, and a one-second pause between batches. A partially
successful batch is not retried. No alternate provider, proxy, rate-limit bypass,
fundamentals request, broker request, model, or LLM is involved.

The timeout is not a guaranteed whole-run deadline: a large universe can take
several minutes, and the provider library makes multiple HTTP requests. Exceptions
identifying rate limits stop the refresh. The provider can also suppress individual
errors and return missing bars; the final coverage check handles these failures.
Actual Yahoo availability and service quotas remain outside this module's control.

All generated files live in `root/prices`: `spy.parquet`, optional
`equities.parquet`, `universe.json`, `sectors.json`, and `validated.json`.
The cache path must be outside the shared source. Each file is atomically replaced.
The complete policy must pass before any of these files is published. A refresh
below 90% coverage leaves an existing cache and validation marker unchanged.
An old marker never grants freshness: every read checks the actual bars again.

Content fingerprints incorporate the requested stock list, even for completely
absent stocks. Separate source provenance hashes include source paths, file size
and modification time, and universe/sector content. Provenance metadata can change
without changing the portfolio input content hash. No whole legacy Parquet file
is read just to hash it.

## Verification

Run:

```sh
.venv/bin/python -m unittest discover -s tests -p test_quant_data.py -v
```

The tests use local Parquet fixtures and mocked public downloads. They cover
immutable source files and 400-day filtering, exact-session cache reuse, isolated
refresh of stale sources, requested-universe coverage, invalid/zero-volume bars,
failed-refresh cache preservation, missing SPY sessions, download bounds, and
absence of broker/model/LLM imports. They do not establish live Yahoo availability,
exchange-calendar correctness in the caller, or strategy performance.
