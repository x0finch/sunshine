# Sunshine

A NautilusTrader service that runs arbitrage strategies behind an independent risk
layer. First strategy: sell a weekly out-of-the-money OKX BTC option on the side a 30-day
moving average points to, flipping by buying back first. No leverage.

- Rules for contributors and agents: [CLAUDE.md](CLAUDE.md)
- Setup, switches, recovery: [docs/operations.md](docs/operations.md)
- What was verified, what differs from the spec, what is open: [docs/findings.md](docs/findings.md)

## Run locally

```
uv sync
uv run pytest -q

# Dry run on public demo data, no credentials needed:
DRY_RUN=true TRADING_ENABLED=true PAPER_EQUITY_BTC=1 uv run python -m arb.main

# Independent check of today's decision:
python scripts/shadow.py --demo
```

With OKX demo credentials in the environment (see `.env.example`) the same command reads
the real account. Orders are sent only when `DRY_RUN=false` and `TRADING_ENABLED=true`.

## How an order leaves the process

```
DailyCycle ── OrderIntent ──▶ OrderRouter ──▶ RiskGate ──▶ Broker (NautilusTrader) ──▶ OKX
   decides                     the only exit     may refuse     second gate: engine rate limits
```

The database, metrics and Telegram sit beside this path, never on it.
