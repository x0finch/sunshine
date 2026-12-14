# Sunshine

A trading service on NautilusTrader that runs pluggable arbitrage strategies behind an
independent risk layer. One codebase, two environments: `sunshine-live` sells roughly
two-week OKX coin-margined BTC options struck at the 30-day moving average with real
funds; `sunshine-sandbox` paper-trades candidate strategies on live market data.

## Hard rules (override everything else)

1. **Never modify framework source.** NautilusTrader is installed from the package index
   at a pinned version. All extensions live in this repository.
2. **Never touch secrets.** Do not read, print or commit API keys or passphrases. Each
   strategy has exactly two exchange keys, a trade key and a read-only key of one
   subaccount: a human adds them to the key library in the web console, encrypted in the
   browser, and names them when enabling the strategy. The subaccount a strategy trades on
   is the one its keys belong to. The trade key is held and decrypted only by the signing
   machine. Binding it to the signing machine's egress IP is the human's choice: once the
   signing machine's egress IPs are configured, it takes only trade keys bound to exactly
   those; until then, only trade keys bound to no IP. The read-only key is decrypted by the process
   manager, which hands each live strategy process its own key only. Master keys arrive
   only through environment variables; `.env` stays in `.gitignore`. Adding or removing a
   key, and naming a strategy's keys, needs a passkey-signed approval. No other component, the web layer included, ever
   sees a plaintext key. An agent never enters, reads or replaces a key. Each component
   connects to the database with its own role, granted only the tables it needs.
3. **Every order goes to the signing machine.** A live strategy never calls a trading
   client; it hands an `OrderIntent` to `OrderRouter`, which passes it to the signing
   machine, where a human approves it with a passkey. A paper strategy asks its gate
   (`risk/stake_gate.py`) before every simulated order. An agent strategy is a strategy,
   and its orders follow the same path.
4. **The platform judges no strategy's risk.** A v2 strategy carries no platform limits
   and no engine trading state: every order waits for a human's passkey at the signing
   machine, and a strategy's own settings are commands it declares (`sunshine.commands`),
   each press of which needs a passkey-signed approval. The built-in v1 live node keeps
   the hard caps in `config/risk*.yaml`, protected by CODEOWNERS and changed only through
   a pull request a human approves. The signing machine has no limits of its own.
5. **The live app is human-controlled.** Enabling a strategy (choosing demo or live and its
   two keys), putting a strategy code version live and resuming the signing machine need a human's
   passkey-signed approval every time.
   Deploying a release needs a human reviewer's approval of the GitHub environment `release`
   every time (workflow **Release**); whoever can get a run approved there can deploy to
   every app, the signing machine included. Strategy code an agent submits runs on the service
   only after a human has reviewed that exact version; agents test their code outside the
   service, on machines that hold no key. A live strategy trades only through its own
   `OrderRouter`. The `OrderRouter` hands every order to
   the signing machine, the only component that holds a key able to trade. The signing
   machine verifies every signature, says in one Telegram sentence what it received, and
   places every order only after a human's passkey approval, always; there is no automatic
   approval. It keeps its checks of each key at OKX, HALTED and tighten-only, and one floor:
   a close never trades more than the position the venue holds.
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

- Talk to the maintainer in Chinese, every reply: plain words, one thing per sentence.
- Everything in the repository is English: code, comments, docs, test names, commits.
- The console's user-facing text is Chinese; everything else in the repository stays English.
- Comments say only what the code cannot: the reason behind a non-obvious choice.

## Layout

```
apps/engine/       the NautilusTrader engine; every command below runs here
  src/arb/
    core/        framework-free logic: signal, expiry, selection, sizing, decision,
                 chaser, daily cycle, ports
    risk/        gate (pre-trade), router (the only way out), monitor (continuous)
    strategies/  one file per strategy; orchestration only
    runtime/     NautilusTrader wiring: live node (`app.py`), validation node
                 (`sandbox_app.py`), venue adapters, entry point
    store/       PostgreSQL store, in-memory store, SQL migrations
    items/       hashing, signing and chain checks for items and receipts
    obs/         metrics, Telegram and heartbeat outbox, event fan-out
    control/     operator commands: tunable parameters, pause, close, halt (Telegram);
                 the console's control API (`approvals.py`)
    supervisor/  the process manager: key intake for read-only keys, item keys, one
                 live node per strategy with backoff and halt; hosted code's confinement
    hosted/      a hosted strategy's warden (desk, guard, facilities), egress proxy, self-test
  src/sunshine/  the platform interface, the only service code a hosted strategy can import:
                 its storage, notify and account reads, and the in-sandbox runner
  templates/     hosted strategy templates as source files (`scripts/make_templates.py`
                 writes them to contracts/templates)
  config/        one YAML per strategy, one risk YAML per strategy family, and
                 env/live.yaml and env/sandbox.yaml listing what each environment runs
  tests/         unit tests on fakes; no framework or network needed
apps/signer/       the signing machine (TypeScript): item checks, XState order machine,
                   receipt chain, OKX client, Drizzle item-store schema and migrations
apps/web/          the console (TanStack Start): Better Auth sign-in, passkey approvals
packages/ui/       beUI components vendored from folio2; never edit them, compose them
contracts/         item and receipt schemas, shared test vectors, the release's templates
docs/              findings, operations, strategy records; `v2-setup.md` for the human steps
ops/rehearsal/     the whole v2 path locally against a fake OKX, from the deploy images
```

Adding a strategy class means one file in `strategies/` and one YAML in `config/`. A live
instance of a class the live node already hosts is added from the console without a deploy
(`strategies` table; a passkey-signed registration puts it live, `docs/v2-setup.md`). Shared
pieces (chaser, risk, notifications) never move into a strategy file. A new strategy
starts in `config/env/sandbox.yaml`. In both environments the framework loads
strategies by import path (`ImportableStrategyConfig`); that takes only JSON values, so
a built-in strategy gets its collaborators through `runtime/shared.py`.

A hosted strategy is different: its approved bundle is all of its code. In its sandbox it
can import NautilusTrader, the standard library, the installed libraries and the platform
interface (`sunshine`); the rest of the service is not on disk there, so a platform upgrade
never changes a strategy. Logic it shares with a built-in strategy is copied into its
bundle, never imported.

## Design rules

- Decision logic is pure functions; the strategy class only orchestrates. Anything that
  can be tested without starting the framework must be.
- Test behaviour, not units for their own sake. A test drives the code from the outside
  the way production does and asserts what an outsider can observe (an order, a receipt,
  a message, what a restart recovers), and is named for that behaviour. Fakes stand in
  only for the outside world: venue, network, clock. Do not write a test that only
  restates an internal function or a mock's own wiring.
- `core/` and `risk/` never import `nautilus_trader`. Only `runtime/` and `strategies/` do,
  and on the hosted side `sunshine` and `hosted/`. `sunshine` never imports `arb`.
- A strategy is independent: it records the orders it placed and the positions it holds in
  its own storage and decides by itself. The platform calls its lifecycle (start, stop,
  resume) and does not cross-check its subaccount for it.
- The v1 risk gate re-reads positions, equity, quotes and contract terms itself. It does
  not trust numbers computed by a strategy.
- Only the signing machine tightens automatically (normal → tighten-only, or HALTED). Only a
  human moves it back, with a passkey-signed resume from the console.
- The main database, dashboards and alerts sit off the order path: a failure there is
  reported and never blocks or breaks an order. The item store is the one database on it:
  the signing machine trusts nothing there that it cannot verify by signature, and when its
  receipt chain does not match, it only tightens.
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
| Strategy state across restarts | `on_save` / `on_load` with `with_save_state`; needs a cache database (Redis with TLS, or Postgres without), so a confined hosted strategy keeps its book through its warden instead (`docs/findings.md`) | yes |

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
uv run python -m arb.cli migrate   apply database migrations
```

The TypeScript side runs from the repository root with Node 26 and pnpm, on the Vite+
toolchain (`vp`: Vite 8, Rolldown, Vitest, Oxlint, Oxfmt). TypeScript 7 checks types;
Node runs `.ts` files directly, so only erasable syntax is allowed.

```
pnpm install                                   install
pnpm exec vp check                             format, lint, types (`--fix` to fix)
pnpm --filter @sunshine/signer test            signer unit tests
ITEM_STORE_TEST_URL=... pnpm --filter @sunshine/signer test:db   role and trigger tests
pnpm --filter @sunshine/signer typecheck       tsc (catches what vp check does not)
pnpm --filter @sunshine/web dev                console on :3000
```

Front end: use only beUI components and follow `apps/web/DESIGN.md`. Compare every page
with https://beui.dev in a screenshot before calling it done.

## Git

- Branch from `main`; never push to `main`. Small commits, conventional-commit messages.
- Two environments: preview, temporary while the platform is being built, and release,
  which deploys only with a human's approval. Agent strategy code is not deployed this
  way; it follows the reviewed-version flow.
- `v2` collects the platform described in the design doc; until release replaces them,
  the current `sandbox` and `live` branches keep deploying the current apps.
- Each commit passes tests, lint and types.
- A console preview for screenshots lives in `apps/web/src/routes/zz-preview.tsx`, ignored by
  git; it and the `routeTree.gen.ts` change it causes are never committed. Delete it and
  restore `routeTree.gen.ts` before committing real work.
