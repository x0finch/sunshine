# Sunshine

A light trading platform on NautilusTrader that strategies extend. The platform ships no
strategy, no strategy logic and no risk layer of its own: every strategy is code a human
reviewed and approved (a hosted bundle or a remote agent's), and every order it places waits
for a human's passkey at the signing machine. The old app (`sunshine-live`, its built-in
seller and the validation app) lives on the `main` branch and deploys from there.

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
   machine, where a human approves it with a passkey. An agent strategy is a strategy,
   and its orders follow the same path.
4. **The platform judges no strategy's risk.** A strategy carries no platform limits and
   no engine trading state: every order waits for a human's passkey at the signing machine,
   and a strategy's own settings are commands it declares (`sunshine.commands`), each press
   of which needs a passkey-signed approval. The platform defines no strategy settings and
   holds no strategy-specific text. The signing machine has no limits of its own.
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
- What code can say gets no comment. A comment says only what the code cannot: the reason
  behind a non-obvious choice, beside the line that depends on it.
- What a comment can say gets no document. There is no `docs/` directory.
- A step only a human can take is written where the human meets it: a script's output, a
  config file's comment, a page or a message.
- What a change fixed goes in its pull request, never in a file.

## Layout

```
apps/engine/       the NautilusTrader engine; every command below runs here
  src/arb/
    orders.py    the order intent a warden hands to the signer, its contract and position
    okx_rest.py  the warden's and the supervisor's reads of OKX with a read-only key
    store/       what a warden records (fills, orders, reports), warden tables, SQL migrations
    items/       hashing, signing and chain checks for items and receipts; the signer route
    obs/         metrics, Telegram and heartbeat outbox, the platform's own notices
    supervisor/  the process manager: key intake for read-only keys, item keys, each
                 strategy's lifecycle (the one machine that starts, restarts and stops its
                 processes); strategy commands; hosted confinement
    hosted/      a hosted strategy's warden (desk, router, guard, facilities, commands),
                 egress proxy, self-test
  src/sunshine/  the platform interface, the only service code a hosted strategy can import:
                 its storage, notify and account reads, commands and report, and the
                 in-sandbox runner
  templates/     hosted strategy templates as source files (`scripts/make_templates.py`
                 writes them to contracts/templates)
  tests/         tests on fakes for the venue, network and clock
apps/signer/       the signing machine (TypeScript): item checks, XState order machine,
                   receipt chain, OKX client, Drizzle item-store schema and migrations
apps/web/          the console (TanStack Start): Better Auth sign-in, passkey approvals
packages/ui/       beUI components vendored from folio2; never edit them, compose them
contracts/         item and receipt schemas, shared test vectors, the release's templates
ops/rehearsal/     the whole v2 path locally against a fake OKX, from the deploy images
```

A strategy is never added to the platform's code. An agent submits it, a human reviews that
exact version and puts it live from the console; a template the release
ships (`templates/`, `contracts/templates/`) is strategy code too, approved the same way, and
imports nothing from `arb`. A hosted strategy's approved bundle is all of its code: in its
sandbox it can import NautilusTrader, the standard library, the installed libraries and the
platform interface (`sunshine`); the rest of the service is not on disk there, so a platform
upgrade never changes a strategy. Logic it shares with another strategy is copied into its
bundle, never imported.

A strategy reports itself: its `report()` returns a report in the shape of
`contracts/schemas/report.schema.json` (summary, state, next decision, positions, profit,
figures and details; every text in Chinese, every time in UTC, each value with its kind). The
platform asks for it after the strategy starts, after each command it answers and when a
human presses 刷新, keeps the last good one, and shows it as the strategy's own word. The
platform reads nothing of the venue to show a strategy's account.

Two state machines say where a strategy stands, each owning its part. The approval machine
(`contracts/approval_states.json`) is how a human's approval of a version went: waiting, the
signer's hold, applied, undone, refused or rejected. The lifecycle
(`contracts/strategy_lifecycle.json`: draft, starting, running, restarting, stopping, off) is
what runs: the supervisor is that machine, entering a state starts, restarts or stops the
processes, and no other code path does. Its guard into starting is `runs` (enabled, with the
signer holding or having applied the enable the supervisor applied). The supervisor stores the
current state and every transition; the console and MCP read them and derive nothing.

## Design rules

- The platform holds no strategy logic. Anything of its own that can be tested without
  starting the framework must be.
- Test behaviour, not units for their own sake. A test drives the code from the outside
  the way production does and asserts what an outsider can observe (an order, a receipt,
  a message, what a restart recovers), and is named for that behaviour. Fakes stand in
  only for the outside world: venue, network, clock. Do not write a test that only
  restates an internal function or a mock's own wiring.
- Only `sunshine` and `hosted/` run `nautilus_trader` (the supervisor's confinement only
  locates it on disk). `sunshine` never imports `arb`.
- A strategy is independent: it records the orders it placed and the positions it holds in
  its own storage and decides by itself. The platform starts, restarts and stops it only
  through its lifecycle and does not cross-check its subaccount for it.
- A warden closes from what it reads of the venue itself, never from numbers a strategy
  computed. What a strategy holds and earns is shown only as its own report.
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
| Strategies chosen by configuration | `trading.ImportableStrategyConfig`, `LiveNode.add_strategy_from_config` | no |
| Adding or stopping strategies at runtime | `trading.Controller`, `LiveNodeBuilder.with_controller` | no |
| Backtests | `backtest.BacktestEngine`, option fee models | yes |
| Account equity and floating profit, computed | `Portfolio.equity`, `Portfolio.unrealized_pnls` (balance plus positions at mark; not the venue's own figure) | yes |
| Strategy state across restarts | `on_save` / `on_load` with `with_save_state`; needs a cache database (Redis with TLS, or Postgres without), so a confined hosted strategy keeps its book through its warden instead | yes |

Undocumented parts of a pre-release may be incomplete: prove them with a small experiment
before a design depends on them.

Known gaps that forced our own code, each checked against the source at the pinned tag: no
venue equity in the OKX adapter (`okx_rest.py` reads it for a strategy's `account()`); no event at option expiry on a live venue; no TLS in the
framework's PostgreSQL client; the cache reserves full history for every instrument it hears
a status for (`sunshine/runner.py` lowers it).

## Commands

```
uv sync                 install pinned dependencies
uv run pytest -q        tests
uv run ruff check .     lint
uv run ruff format .    format
uv run mypy             types
uv run python -m arb.supervisor     run the process manager (reads .env values from the environment)
uv run python -m arb.cli migrate    apply database migrations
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
- `v2` collects the platform described in the design doc. The old apps live on `main`,
  and its `sandbox` and `live` branches keep deploying them; nothing on `v2` builds them.
- To deploy v2: merge `v2` into the `release` branch ("Merge v2 into release", a merge commit,
  never a rebase or force-push), push it, then start the **Release** workflow on `release`.
  The `release` environment refuses every other branch, `v2` included. A human then approves
  the environment in the run; an agent never does. Release deploys whatever `v2` holds, so
  say which merged pull requests a release ships before starting it.
- Each commit passes tests, lint and types.
- A console preview for screenshots lives in `apps/web/src/routes/zz-preview.tsx`, ignored by
  git; it and the `routeTree.gen.ts` change it causes are never committed. Delete it and
  restore `routeTree.gen.ts` before committing real work.
