# Sunshine

A light trading platform on NautilusTrader that strategies extend. Strategies carry their own
states, parameters, commands and pages; the platform only hosts them. The owner signs every
trade on their phone and the engine sends it; neither can trade without the other. The old app
(`sunshine-live`, its built-in seller and the validation app) lives on the `main` branch and
deploys from there.

```
data, orders, commands:  human <-> frontend <-> engine <-> venue
notifications:           engine -> Telegram -> human
```

These rules describe v3, which is built in the phases of issue #108. Until Phase 4 replaces it,
`apps/signer` is still in the tree and works as its own code and tests say: fix it if it breaks,
add nothing to it, and never deploy v3 with both ways of trading.

## Hard rules (override everything else)

1. **Never modify framework source.** NautilusTrader is installed from the package index
   at a pinned version. All extensions live in this repository.
2. **Never touch secrets.** Do not read, print or commit API keys or passphrases. The trade key
   exists only on the owner's phone, encrypted there, bound to the engine's IP and without the
   right to withdraw. The engine holds read-only keys, which a human puts there. Cloudflare
   holds no venue key. An agent never enters, reads or replaces a key. `.env` stays in
   `.gitignore`.
3. **A human signs every trade.** There is no exception and no setting for one. The phone signs
   the exact request; the engine checks that it equals the proposal, checks the limits, records
   it, then sends it once. No answer from the venue never causes a resend: the engine looks the
   order up, and asks for a new signature only once the old request can no longer be accepted
   and the order is not there. A strategy never calls a trading client; it proposes.
4. **The engine keeps the total limit.** The limit lives in the engine's own configuration, and
   no strategy, agent or page can change it. The maximum loss of an order comes from its venue
   package, never from the strategy; no figure, no order. A close never trades more than the
   position the venue holds. Everything else about risk belongs to the strategy. The platform
   defines no strategy settings and hard-codes no strategy type and no venue: agents add both
   over MCP, as packages.
5. **The owner controls what runs.** There are three roles: one owner, viewers who only read, and
   agents, who come in over MCP, read, and submit packages. Every endpoint and MCP tool names the
   roles it serves; one that names none serves the owner only, whatever a page shows. Each agent
   has its own name and credential, stored only as a hash and removable on its own. A strategy
   proposes orders with its own identity, never with an agent's.
   What lets more happen needs the owner's passkey: signing an order, putting a package version
   live, rolling one back, sending a command, lifting an emergency stop, adding an agent or a
   viewer. What only stops something does not, so stopping is never held up: rejecting an order
   or a version, banning a version, the emergency stop, removing an agent or a viewer. The
   engine itself checks the passkey, against a public key in its own configuration.
   Package code runs only after the owner has approved that exact
   version. Deploying a release needs a human's approval of the GitHub environment `release`
   every time, and no agent may deploy the page the phone signs on.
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

11. **Every state is explicit.** Anything that changes over time is a state machine defined in
    `contracts/machines/`, and every app reads that file.
    - One owner per machine: only it changes the state, the others show what it stored.
    - One stored `state` field, written in one transaction with the log of the transition. Never
      piece a state together from booleans, timestamps or missing rows.
    - Restarts, timeouts and lost answers are events. An event with no transition changes
      nothing and is logged.
    - Store the state before running its effect.
    - Two things that vary independently are two machines.
    - Test every state with every event, the ignored ones included.

## Language

- Talk to the maintainer in Chinese, every reply: plain words, one thing per sentence.
- Everything in the repository is English: code, comments, docs, test names, commits.
- Everything the maintainer is shown or sent is Chinese: the console, every Telegram message
  from the platform or a strategy, a strategy's report, its commands and
  their replies, a template's title and description. A test asserts the Chinese text.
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
    supervisor/  the process manager: read-only keys, each strategy's lifecycle, confinement
    hosted/      a hosted strategy's warden, its egress proxy, the self-test
    items/       hashing, signing and chain checks for items and receipts
    store/       what a warden records; SQL migrations
    obs/         metrics, Telegram, heartbeat
    okx_rest.py  reads of OKX with a read-only key
  src/sunshine/  the platform interface, the only service code a hosted strategy can import
  templates/     hosted strategy templates (`scripts/make_templates.py` writes contracts/templates)
apps/signer/       v2's signing machine (TypeScript, XState, Drizzle); Phase 4 deletes it
apps/web/          the console (TanStack Start, Better Auth)
packages/ui/       v2's beUI components; Phase 5 deletes them
contracts/         what the apps must agree on: schemas, state machines, shared vectors
  machines/      v3's state machines, one file each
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

A strategy reports itself through `report()` (`contracts/schemas/report.schema.json`). The
platform keeps the last good report and shows it as the strategy's own word; it reads nothing
of the venue to show a strategy's account.

The supervisor still runs v2's two machines, `approval_states.json` and
`strategy_lifecycle.json`; `machines/package_version.json` and `machines/strategy_run.json`
replace them in Phase 3. Until then a change to the supervisor follows the v2 files.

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
- Only a human lifts an emergency stop.
- The frontend, its database and Telegram sit off the path of an order already signed: a failure
  there is reported and never blocks, repeats or breaks it. The engine opens no port; it connects
  out to the frontend.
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
venue equity in the OKX adapter (`okx_rest.py` reads it for a strategy's `account()`); no
event at option expiry on a live venue; no TLS in the framework's PostgreSQL client; the cache
reserves full history for every instrument it hears a status for (`sunshine/runner.py` lowers
it).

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

Front end: shadcn/ui's `base-vega` components on Base UI, in the manner of Linear. The look comes
from theme variables only; page code holds no colour value. Compare every page side by side, in
screenshots, with its reference, list the differences and fix them before calling it done. Pages
not yet moved keep beUI until Phase 5; never mix the two on one page.

## Git

- Work on v3 branches from `v3` and is merged into it by the owner. Never push to `main`. Small
  commits, conventional-commit messages.
- `v3` starts from `v2`, which takes no more work. The old apps live on `main`, and its
  `sandbox` and `live` branches keep deploying them.
- Nothing deploys `v3` yet. The **Release** workflow still deploys v2 from the `release` branch:
  do not merge `v3` into it.
- A human approves every deployment in the run; an agent never does. Say which merged pull
  requests a release ships before starting it.
- Each commit passes tests, lint and types.
- A console preview for screenshots lives in `apps/web/src/routes/zz-preview.tsx`, ignored by
  git; it and the `routeTree.gen.ts` change it causes are never committed. Delete it and
  restore `routeTree.gen.ts` before committing real work.
