# TimesFM Quant Overlay and Oracle Cleanup Implementation Plan

**Goal:** Add a fail-closed TimesFM exposure overlay to shadow, preserve quant-only live trading, and reclaim unused Oracle resources.

**Architecture:** Generate a pinned SPY forecast artifact locally. Validate and consume only the tiny artifact on Oracle. Apply it after deterministic quant plan creation and before execution. Keep live influence at zero and shadow influence at 10%.

**Tech:** Python 3.11, unittest, TimesFM 2.5 research environment, systemd, SSH.

- [x] Add failing tests for artifact security, provenance, freshness, scaling, risk-off behavior, and zero influence.
- [x] Implement `quant_timesfm_overlay.py` as a dependency-light, fail-closed server module.
- [x] Add bounded configuration and apply the overlay in `QuantService` for live and shadow paths.
- [x] Add a broker-free local artifact generator with injected test seams and exact model pins.
- [x] Add the overlay to the shadow release allowlist while excluding TimesFM runtime, checkpoint, and generator.
- [x] Set shadow influence to 0.10; leave live default and environment at 0.
- [x] Run focused tests and the complete test suite.
- [x] Generate the current completed-session SPY signal locally and validate its contents.
- [x] Create a rollback snapshot on Oracle and remove only verified unused workloads/caches.
- [x] Deploy the tested release and signal, reload/restart the affected services, and verify safety/resource state.
- [x] Record exact before/after evidence and remaining limitations.
