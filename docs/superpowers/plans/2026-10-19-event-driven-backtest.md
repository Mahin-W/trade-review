# Event-driven daily backtest implementation plan

1. Add failing offline unit tests and a fixed historical OHLCV fixture.
2. Implement a dependency-light event simulator with a validated execution model, explicit order ledger, volume capacity, decomposed costs, and cash-only sizing.
3. Add an offline comparison runner that replays frozen quant target schedules without writing to or importing the live executor.
4. Run focused tests, the existing strategy tests, an exploratory comparison on frozen historical inputs, and the safe quant test suite.
5. Document framework selection, measured comparison results, assumptions, and remaining gaps. Do not install a framework or change the Oracle service.
