# Sunshine

A NautilusTrader service that runs arbitrage strategies behind an independent risk
layer. First strategy: sell a roughly two-week OKX BTC option struck at the 30-day moving
average (a put above it, a call below), check once a day at 09:00 UTC and buy back when
spot crosses the strike. The three-year replication is in `apps/engine/research/`.

The engine lives in `apps/engine/`; run every command below from there.

- Rules for contributors and agents: [CLAUDE.md](CLAUDE.md)
- Setup, switches, recovery: [docs/operations.md](docs/operations.md)
- What was verified, what differs from the spec, what is open: [docs/findings.md](docs/findings.md)
- Strategy records (claim, rules, backtest, targets): [docs/strategies/](docs/strategies/)

## Run locally

```
cd apps/engine
uv sync
uv run pytest -q

# Dry run on public demo data, no credentials needed:
DRY_RUN=true TRADING_ENABLED=true PAPER_EQUITY_BTC=1 uv run python -m arb.main

# Independent check of today's decision:
python scripts/shadow.py --demo
```

Locally the service talks to OKX's demo environment (`ARB_ENV=demo`). The deployed app
`sunshine-live` runs against the live account. Orders are sent only when `DRY_RUN=false` and `TRADING_ENABLED=true`.

## How an order leaves the process

```
DailyCycle ── OrderIntent ──▶ OrderRouter ──▶ RiskGate ──▶ Broker (NautilusTrader) ──▶ OKX
   decides                     the only exit     may refuse     second gate: engine rate limits
```

The database, metrics and Telegram sit beside this path, never on it.
