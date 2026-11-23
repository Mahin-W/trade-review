# Standalone quant runtime dependency audit

Date: 2026-10-04. Scope: local source inspection and installed package metadata. This audit did not contact or change the remote service, broker account, research cron, or installed environments.

## Runtime boundary

The standalone shadow entrypoint is `quant_runner.py`. Its release uses an explicitly injected `ReadOnlyBroker`, isolated data, and `quant_config.py`. It does not need the legacy `main.py` supervisor, LLM providers, web research, fundamental-data pipeline, model training, or legacy trading strategies.

The distinction is an import and deployment boundary, not a claim about investment performance. Removing a dependency does not establish that the resulting strategy will outperform any benchmark.

| Component | Why it belongs in the standalone release |
| --- | --- |
| `quant_runner.py` | Explicit shadow entrypoint and process lifecycle. |
| `quant_config.py` | Minimal quant settings and explicitly selected credentials, without importing the legacy configuration. |
| `quant_broker.py` | Read-only account, position, clock, calendar, and asset access. |
| `quant_data.py` | Market universe, sectors, daily prices, and isolated cache management. |
| `quant_service.py` | Coordinates data refresh, validated policy output, diagnostics, and performance reporting. |
| `quant_executor.py` | Validates and previews the plan in shadow mode. The standalone runner injects its broker explicitly. |
| `quant_policy.py` | Deterministic portfolio policy. |
| `strategy_lab.py` | Supplies `SignalEngine`, which the policy imports. This dependency remains even though the same file also exposes offline research functions. |
| `quant_performance.py` | Reports comparable, explicitly imported performance observations. |
| `runtime_safety.py` | Local process locking and bounded wait utilities. Uses the standard library. |

`quant_replay.py` is an optional offline diagnostic CLI, not a daemon dependency. Quant-specific requirements, service definitions, environment examples, and operating instructions may accompany the source allowlist. Tests belong in development and verification; they are not runtime imports.

The service and executor may retain lazy legacy-broker fallbacks for compatibility with the original application. A lazy fallback is not part of the standalone runtime dependency closure when the runner always supplies its read-only broker. Deployment verification must check that this injected path works without `market.py` being present.

## Python dependencies

The required direct dependency set is:

| Distribution | Runtime use | Version installed locally during this audit |
| --- | --- | --- |
| `alpaca-py` | Read-only broker API and calendar request types. | `0.43.5` |
| `pandas` | Daily price frames, policy preparation, and Parquet I/O. | `3.0.3` |
| `numpy` | Finite-value validation, signals, and portfolio calculations. | `2.4.6` |
| `pyarrow` | Parquet engine for price caches and offline inputs. | `24.0.0` |
| `yfinance` | Daily adjusted market prices. | `1.5.1` |
| `requests` | Alpaca/yfinance HTTP dependency. | `2.34.2` |
| `python-dotenv` | Explicit quant environment-file parsing. | `1.2.2` |

These versions are observations from local distribution metadata, not a claim that every deployment platform has been tested with them. A separate `requirements-quant.txt` avoids altering the original application's environment. Record or pin the versions actually verified for a release.

The old Wikipedia universe fallback uses `pandas.read_html`, which needs an HTML parser such as `lxml`. If the isolated data module retains that fallback, include `lxml`; otherwise it is not a direct runtime requirement. Do not silently retain the fallback while dropping its parser.

The following direct dependencies from the original `requirements.txt` are unnecessary for this runtime: `anthropic`, `lightgbm`, `scikit-learn`, `matplotlib`, `ddgs`, and `tradingview-ta`. Neither `strategy_lab.py` nor `quant_policy.py` imports a trained-model package. The ridge calculation contained in the offline strategy comparison uses NumPy directly.

Transitive packages remain necessary even when they are not named as direct dependencies. For example, Alpaca uses Pydantic, requests, msgpack, pytz, SSE support, and websockets; yfinance uses curl-cffi, Beautiful Soup, peewee, protobuf, and other support packages. Do not manually remove their dependency closure. Local metadata resolution for the direct roots above did not include `anthropic`, `lightgbm`, `scikit-learn`, `matplotlib`, `ddgs`, `tradingview-ta`, `anyio`, or `h2`.

The original requirements contain security floors. `urllib3` and `soupsieve` remain in the quant dependency closure and their existing floors should be preserved. `pip` and `setuptools` are installation tools, not imported quant application modules. This audit checks dependency membership; it does not repeat the separate vulnerability audit.

## Why the legacy configuration and gateway are excluded

Before the standalone extraction, `quant_service.py` and `quant_executor.py` imported `market.py` at module load. Broker injection alone did not remove that import. The gateway imports `config`, `journal`, and `log` and contains lazy imports of `report`, `analyst`, `macronews`, and `claudresearch`. Some paths already have quant-mode guards, but omitting the gateway entirely is the clearest standalone boundary.

The original `config.py` has import-time side effects: it creates `data_cache`, `models`, `logs`, and `reports`; reads the sibling `.env`; loads LLM and SMTP settings as well as broker settings; and parses many unrelated environment values. `reload_keys()` reloads that `.env` with overrides. The original `log.py` installs global root handlers and writes `logs/bot.log`. Consequently neither file belongs in the isolated release now that `quant_config.py` and standard logging replace them.

This does not mean merely importing the old configuration calls an LLM. It means the old configuration loads unrelated settings and cannot substantiate a claim that the standalone process does not load legacy provider secrets.

## Data and research separation

The quant runtime needs universe membership, sector classifications, adjusted daily OHLCV including SPY, and broker observations. It reads supplied universe/sector files and refreshes missing or stale prices into its own cache. It does not generate or refresh universe membership or sector classifications; their freshness depends on the source producer or operator provisioning. Deliberate offline fixtures must be explicit, validated inputs.

It does not need legacy focus rankings, trained model files, fundamentals, analyst opinions, macro-news packets, Claude briefings, research scorecards, or legacy order/position ledgers. Do not copy `data_cache/`, `models/`, `logs/`, `reports/`, `.env`, `research_results/`, or `research_bot/` wholesale into the new release. Performance history must only be imported when account identity, dates, cash flows, and benchmark comparison are explicit; old reports are not automatically compatible performance observations.

The research files can remain available for offline investigation. Retaining an offline tool in the repository is different from importing or running it in the deployed service. `strategy_lab.py` is the one intentional shared file in this boundary because it supplies the frozen signal implementation.

## Archive and deployment guidance

Use an explicit allowlist to build the new release. Keep the original checkout and its state intact while the original service remains live. Do not delete modules used by that service or uninstall packages from its environment as part of deploying the standalone shadow process. Archive or remove legacy files only after a separately authorized cutover and verified rollback snapshot.

Do not use the existing `service/deploy_linux.sh` for the standalone release: it installs the legacy requirements, can provision Ollama and SearXNG, and installs `claudetrader.service` running `main.py`. The existing `service/push_to_server.sh` also targets the original checkout with a broad source sync. Neither is an isolated quant deployment mechanism.

Verification for the finished extraction should run in a directory containing only the release allowlist and a clean quant dependency environment. Check startup and an injected-broker shadow cycle there; assert that legacy modules are not imported, broker mutation methods are unavailable, and generated files stay in the new runtime directories. The source and metadata inspection in this document alone do not establish that those end-to-end checks have passed.
