# One-setting manual cutover

Preparation verified on October 5, 2026: 363 tests passed locally and 363 passed
using the server's existing Python environment. Inactive staged release:
`/home/ubuntu/alpaca-profile-staging/20261005T152456`. The live apply operation
was not executed; its backup and failure paths were tested with mocked service
commands. Full results are in `research_results/profile_local_tests_2026_10_05.txt`
and `research_results/profile_server_tests_2026_10_05.txt`.

The local `/Users/mahin/alpaca-claude-trader/.env` now has one strategy selector:

```dotenv
TRADING_PROFILE=legacy
```

`legacy` preserves the existing strategy flags. To choose real-money quant
execution, the account owner changes this line to `TRADING_PROFILE=quant_live`,
saves the file, and runs this command **on the Mac**, outside an Ubuntu SSH
session:

```bash
/Users/mahin/alpaca-claude-trader/.venv/bin/python /Users/mahin/alpaca-claude-trader/service/apply_quant_profile.py --apply
```

This is a live-trading activation command. It allows the quant engine to manage
existing holdings, including sales. Saving the local file alone does not update
the Oracle server. The assistant prepares and verifies the release; the account
owner runs the activation command.

The helper stages source and tests without uploading `.env`, credentials, or
local trading state. It verifies SHA-256 hashes, checks the server's existing
Python dependencies, and runs offline tests before stopping the original bot.
It then saves a private source/configuration backup and the existing crontab,
replaces the Python source, changes only the server's `TRADING_PROFILE` entry,
comments out this project's scheduled LLM research job, and starts
`claudetrader.service`. It does not install or upgrade dependencies. If an
existing dependency fails verification, activation stops before replacing code.

The server must already have `ALPACA_PAPER=0`,
`ALPACA_LIVE_CONFIRM=USE-REAL-MONEY`, and its live credentials. The helper does
not create those confirmations or change credentials. It does not cancel
outstanding orders or liquidate positions as a deployment step; the strategy's
normal reconciliation and risk checks apply after activation.

If replacement or startup fails, the helper attempts to leave the original
service stopped and prints the private backup directory under
`/home/ubuntu/alpaca-backups/`. It does not automatically start a second strategy
or restore old execution ledgers. A stopped service cannot provide ongoing
bot-managed risk maintenance. Inspect the error before any restart.

For an inactive staging verification without changing the running bot, omit
`--apply`. The separately deployed `alpaca-quant-shadow.service` always uses a
GET-only broker and overrides any inherited live profile with `quant_shadow`.

`quant_paper` requires explicit paper account selection and compatible server
credentials. Switching a currently live account to paper is not a one-line
credential conversion. `quant_shadow` is supported by configuration, but the
cutover helper directs previews to the separate shadow service so that previewing
does not inadvertently replace management of existing real-money positions.

After a user-initiated activation, inspect the service log and current
`data_cache/quant/status.json`. Systemd reporting `active` proves that the process
started; it does not prove fresh market data, successful execution, PDT eligibility,
or future investment performance. Tests and backtests do not establish that this
strategy will beat the S&P 500 or avoid losses.

The SSH private key is on the Mac at
`/Users/mahin/.ssh/oracle-trader.key`. The earlier
`/home/ubuntu/.ssh/oracle-trader.key` error used a path on the Ubuntu server;
running the helper on the Mac avoids that path mismatch.
