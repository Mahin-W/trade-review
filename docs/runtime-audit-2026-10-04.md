# Supervisor runtime audit — 2026-10-04

Changes are prepared in source only. No service was restarted, no deployment was performed, no credentials were read, and no broker calls were made by this audit. Tests replace broker/config/provider interactions with offline fixtures.

## Reproduced failures and repairs

1. **Missing LLM credentials disabled risk at startup.** `run()` originally returned before `maintain_risk()` whenever either Alpaca or the selected LLM key was absent. A regression with valid broker-key presence and a missing Claude key recorded zero risk calls. The LLM-key case now logs the unavailable brain and continues through startup risk maintenance. Missing broker credentials still prevent broker activity because authenticated risk maintenance is unavailable. LLM decision paths must independently fail closed; this change does not authorize trading on a failed LLM response.
2. **Failed bootstrap suspended protection for 30 minutes.** With no usable focus cache, a nightly-job exception called `time.sleep(1800)`. The regression observed an uninterrupted requested 1,800-second sleep. Retry waits now invoke risk maintenance immediately, between sleeps of at most 30 seconds, and when the wait completes. Ordinary poll waits and outer-crash restart waits use the same helper. Broker maintenance exceptions are logged and subsequent checks continue. The retry deadline uses a monotonic clock.
3. **Duplicate supervisors could run concurrently.** The process entrypoint now takes a nonblocking `fcntl.flock` for its entire lifetime, including its internal restart loop. The lock is stored at `~/.alpaca-claude-trader-supervisor.lock`, so the same OS user cannot bypass it simply by starting another checkout. A second holder fails immediately. The descriptor is released on context exit/process death. The lock file is intentionally retained: unlinking would allow separate lock inodes. File creation uses mode 0600 and refuses symlinks; its PID text is diagnostic, not used to determine ownership.
4. **Scheduling depended on the host's timezone.** Supervisor focus dates, data-health age, retrain scheduling, rebalance weeks, and weekly-report day gates now use New York wall-clock time. The regression maps 2026-10-04 02:00 UTC to October 3 at 22:00 New York. Generated-at timestamps and comparison to actual market-close timestamps remain UTC. This fixes the supervisor's scheduling assumptions; it is not a claim that every other module is timezone independent.
5. **Startup diagnostics preceded initial protection.** `freeze.status()` can perform network/broker work and originally ran before the first risk call. A regression recorded `freeze, risk` rather than `risk, freeze`. Freeze diagnostics now run after the first attempted `maintain_risk()` call. Their later execution remains synchronous and can delay subsequent checks, but cannot precede the initial protection attempt.

## Explicit limitations

- **No hard-real-time watchdog:** the process still performs nightly rebuilds, strategy/LLM work, reports, startup freeze inspection, and broker maintenance synchronously. A blocking operation can delay subsequent risk checks. A 30-second maximum *sleep chunk* is not a 30-second guarantee between completed risk evaluations. Broker-side standing protective orders remain important, but this audit does not confirm their current live existence.
- No background risk thread was added because risk maintenance and strategy execution share order/account state. Concurrent cancel/replace/close operations need one shared execution coordinator and idempotency contract first; introducing an unsynchronized thread would add order races.
- The lock applies to supervisors started through the **updated** `main.py` entrypoint. An already-running older process does not retroactively acquire it. Direct helper scripts, calling `run()` manually, other OS users, and other hosts are outside this local lock. Deployment must reconcile existing processes before relying on it; no such reconciliation or restart was executed here.
- `fcntl`/`O_NOFOLLOW` target the existing macOS/Linux service environment. This implementation is not a Windows supervisor lock.
- Missing credentials, broker outages, and broker callback hangs can still make protective action unavailable. Logging and retrying cannot guarantee successful protection.

## Verification

Added `tests/test_runtime_hardening.py`. Before implementation, tests reproduced the zero startup risk calls, 1,800-second failed-bootstrap sleep, missing process lock, and absent timezone helper. Final verification:

```sh
.venv/bin/python -m unittest discover -s tests -p 'test_runtime_hardening.py' -q
.venv/bin/python -m unittest discover -s tests -p 'test_supervisor.py' -v
.venv/bin/python -m py_compile main.py runtime_safety.py tests/test_runtime_hardening.py
```

**Nine runtime tests and both existing supervisor AST tests passed. Compilation passed.** Coverage includes a real separate Python process being rejected by the held lock, lock release/reacquisition, mocked bounded retry timing, continued retry after mocked broker failures, missing-LLM startup protection, failed-bootstrap protection, entrypoint lock wiring, New York day conversion, and initial risk running before network-capable freeze diagnostics. Expected offline error logs were emitted; no live process or broker behavior was exercised.
