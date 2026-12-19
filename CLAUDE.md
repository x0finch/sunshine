# Sunshine

A trading service on NautilusTrader that runs pluggable arbitrage strategies behind an
independent risk layer. One codebase, two environments: `sunshine-live` sells roughly
two-week OKX coin-margined BTC options struck at the 30-day moving average with real
funds; `sunshine-sandbox` paper-trades candidate strategies on live market data.

## Hard rules (override everything else)

1. **Never modify framework source.** NautilusTrader is installed from the package index
   at a pinned version. All extensions live in this repository.
2. **Never touch secrets.** Do not read, print or commit API keys or passphrases. Secrets
   arrive only through environment variables; `.env` stays in `.gitignore`. Live keys are
   set by a human only.
3. **Every order goes through the risk layer.** A live strategy never calls a trading
   client; it hands an `OrderIntent` to `OrderRouter`. A paper strategy asks its gate
   (`risk/stake_gate.py`) before every simulated order.
4. **Only humans change risk limits.** `config/risk*.yaml` is protected by CODEOWNERS. An
   agent that needs a change opens a separate pull request and explains why.
5. **The live app is human-controlled.** `sunshine-live` trades real funds. Deploying,
   configuring, starting or stopping it needs human approval every time; an agent never
   sets its secrets or switches. `sunshine-sandbox` is the validation environment: simulated
   execution only, and it never holds a key that can place an order: no OKX key, and from
   Polymarket only the API credentials of an unfunded wallet, which its price stream
   requires, never that wallet's private key. A strategy moves from
   sandbox to live only through a pull request into the `live` branch that a human
   approves, with its sandbox results in the description.
6. **Follow the official docs, not memory.** Read the docs for the pinned version first
   (index: https://nautilustrader.io/llms.txt). The installed `.pyi` stubs are the ground
   truth for signatures. The 1.x API (`TradingNode`, `on_quote_tick`, …) does not apply.
7. **No merge with failing tests.** Never skip, delete or loosen a test to get green.
8. **Stop and ask when unsure.** List every assumption in the pull request description.
9. **No hard-coded contract numbers.** Multiplier, minimum size and price tick come from
   the venue's instrument definition.
10. **Reuse before you build.** Before writing any component, check what already exists,
    in this order: the pinned NautilusTrader version (the installed `.pyi` stubs are the
    truth, then the docs), then a mature, maintained library. Build your own only when
    nothing fits, and say in the pull request what you checked and why it did not fit.
    Never claim something is "best practice" without a source; say when the docs are
    silent.

## Language

- Talk to the maintainer in Chinese.
- Everything in the repository is English: code, comments, docs, test names, commits.
- Comments say only what the code cannot: the reason behind a non-obvious choice.

## Layout

```
src/arb/
  core/        framework-free logic: signal, expiry, selection, sizing, decision,
               chaser, daily cycle, ports
  risk/        gate (pre-trade), router (the only way out), monitor (continuous)
  strategies/  one file per strategy; orchestration only
  runtime/     NautilusTrader wiring: live node (`app.py`), validation node
               (`sandbox_app.py`), venue adapters, entry point
  store/       SQLite store (live, on a Fly volume), PostgreSQL store (before 2026-12),
               in-memory store, SQL migrations, history backfill
  obs/         metrics, Telegram and heartbeat outbox, event fan-out
  control/     operator commands: tunable parameters, pause, close, halt (Telegram)
config/        one YAML per strategy, one risk YAML per strategy family, and
               env/live.yaml and env/sandbox.yaml listing what each environment runs
tests/         unit tests on fakes; no framework or network needed
```

Adding a strategy means one file in `strategies/` and one YAML in `config/`. Shared
pieces (chaser, risk, notifications) never move into a strategy file. A new strategy
starts in `config/env/sandbox.yaml`. In both environments the framework loads
strategies by import path (`ImportableStrategyConfig`); that takes only JSON values, so
a strategy gets its collaborators through `runtime/shared.py`.

## Design rules

- Decision logic is pure functions; the strategy class only orchestrates. Anything that
  can be tested without starting the framework must be.
- `core/` and `risk/` never import `nautilus_trader`. Only `runtime/` and `strategies/` do.
- The risk gate re-reads positions, equity, quotes and contract terms itself. It does not
  trust numbers computed by a strategy.
- The trading state only tightens automatically (ACTIVE → REDUCING → HALTED). Only a human
  moves it back (`python -m arb.cli resume`).
- The database, dashboards and alerts sit off the order path: a failure there is reported
  and never blocks or breaks an order.
- One live order at a time. A reprice is cancel, wait for the confirmation, resubmit.
- `DRY_RUN` defaults to true and `TRADING_ENABLED` to false. Sending orders is always an
  explicit choice.
- One node per process, one machine per app. Never run the live node in a notebook.

## What the framework already provides

Checked against the installed `2.0.0rc9` stubs. Look here before building anything similar.

| Need | Already in NautilusTrader | Documented? |
|---|---|---|
| A validation environment | `Environment.SANDBOX`: real-time data, simulated execution | definition only |
| Simulated fills, fees, latency | `adapters.sandbox.SandboxExecutionClientConfig` (fill, fee, margin and latency models), `LiveNodeBuilder.add_simulated_exec_client` | no |
| Strategies chosen by configuration | `trading.ImportableStrategyConfig`, `LiveNode.add_strategy_from_config` | no |
| Adding or stopping strategies at runtime | `trading.Controller`, `LiveNodeBuilder.with_controller` | no |
| Polymarket, including 5-minute Up/Down markets | `adapters.polymarket`: `PolymarketUpDownEventSlugConfig`, `PolymarketCryptoTwap`, `PolymarketFeeModel` | yes |
| Backtests | `backtest.BacktestEngine`, option fee models | yes |
| Account equity and floating profit, computed | `Portfolio.equity`, `Portfolio.unrealized_pnls` (balance plus positions at mark; not the venue's own figure) | yes |
| Polymarket historical trades | `adapters.polymarket.PolymarketDataLoader.load_trades` (no keys) | yes |
| Strategy state across restarts | `on_save` / `on_load` with `with_save_state`; needs a cache database (Redis with TLS, or Postgres without) | yes |

Undocumented parts of a pre-release may be incomplete: prove them with a small experiment
before a design depends on them.

Known gaps that forced our own code, each checked against the source at the pinned tag
(evidence in `docs/findings.md`): no index candles and no venue equity or margin ratio in
the OKX adapter; no event at option expiry on a live venue; no Python call to set the
engine's trading state; no TLS in the framework's PostgreSQL client; no execution
algorithm usable on a live node from Python (the native TWAP registers on a backtest
engine only); the adapter's Chainlink streams (`PolymarketCryptoPrice`,
`PolymarketCryptoTwap`) predate the venue's move of price data to PolyBolt, so the
validation environment reads that stream with the `websockets` library; the simulated venue needs an index instrument
the OKX adapter does not load before it can settle options
(`runtime/settlement_index.py`).

## Commands

```
uv sync                 install pinned dependencies
uv run pytest -q        tests
uv run ruff check .     lint
uv run ruff format .    format
uv run mypy             types
uv run python -m arb.main          run the live node (reads .env values from the environment)
ARB_ENV=sandbox TRADING_ENABLED=true uv run python -m arb.main   run the validation node
uv run python -m arb.cli migrate   apply database migrations (DATABASE_PATH, else DATABASE_URL)
uv run python -m arb.cli backfill  copy PostgreSQL history (DATABASE_URL) into DATABASE_PATH
```

## Git

- Branch from `main`; never push to `main`. Small commits, conventional-commit messages.
- Deploys follow branches: a push to `sandbox` deploys `sunshine-sandbox`, a push to
  `live` deploys `sunshine-live`, and `main` deploys nothing. Both
  branches only ever move forward to a commit already on `main`; `live` moves only
  through a pull request a human approves.
- Each commit passes tests, lint and types.
