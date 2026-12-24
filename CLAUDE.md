# Sunshine

A light trading platform that strategies extend; they may use NautilusTrader. Strategies carry their own
states, parameters, commands and pages; the platform only hosts them. The owner signs every
trade on their phone and the engine sends it; neither can trade without the other. The old app
(`sunshine-live`, its built-in seller and the validation app) lives on the `main` branch and
deploys from there.

```
data, orders, commands:  human <-> frontend <-> engine <-> venue
notifications:           engine -> frontend -> Telegram -> human
```

The plan and what is still open are in issue #108.

## Hard rules (override everything else)

1. **Never modify framework source.** NautilusTrader is installed from the package index
   at a pinned version. All extensions live in this repository.
2. **Never touch secrets.** Do not read, print or commit API keys or passphrases. A trade key
   is opened only on the owner's phone. It is stored locked under a secret that only the owner's
   passkey gives out (the passkey syncs through iCloud Keychain or Google's), so Cloudflare keeps
   it and cannot open it, and the engine never gets it. It is bound to the engine's IP and may
   not withdraw; the engine refuses one that is not. The engine holds read-only keys, sealed to
   it by the page a human typed them on. An agent never enters, reads or replaces a key. `.env` stays in
   `.gitignore`.
3. **A human signs every trade.** There is no exception and no setting for one. The phone signs
   the exact request; the engine checks that it equals the proposal, records it, then sends it
   once. No answer from the venue never causes a resend: the engine looks the
   order up, and asks for a new signature only once the old request can no longer be accepted
   and the order is not there. A strategy never calls a trading client; it proposes.
4. **What an order can lose is said before it is signed.** The maximum loss of an order, an
   amount in a coin, comes from its venue package, never from the strategy; no figure, no order.
   A close never trades more than the position the venue holds. The platform sets no limit of its
   own, by the owner's decision: he signs every order and keeps little money at the venue.
   Everything else about risk belongs to the strategy. Every amount is in the strategy's own coin
   and the platform converts none. It defines no strategy settings and hard-codes no strategy type
   and no venue: agents add both over MCP, as packages.
5. **The owner controls what runs.** There are three roles: one owner, viewers who only read, and
   agents, who come in over MCP, read, and submit packages. Every endpoint and MCP tool names the
   roles it serves; one that names none serves the owner only, whatever a page shows. Each agent
   has its own name and credential, stored only as a hash and removable on its own. A strategy
   proposes orders with its own identity, never with an agent's.
   What lets more happen needs the owner's passkey: signing an order, putting a package version
   live, rolling one back, adding a key or changing a strategy's keys, changing its parameters, sending a command, lifting
   an emergency stop, adding an agent or a viewer. What only stops something does not, so stopping is never held up: rejecting an order
   or a version, banning a version, the emergency stop, removing an agent, a viewer or a key. The
   engine itself checks the passkey, against a public key in its own configuration.
   Package code runs only after the owner has approved that exact
   version. Every release needs a human's approval of the GitHub environment `release`; an agent
   never approves one.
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
apps/api/        the whole back end: Hono on Workers, D1, sign-in, roles, MCP
apps/console/    the console: TanStack Start built to static files, no server functions
  src/sign/      where a trade key is typed, opened and used; it never leaves the phone unlocked
apps/engine/     the engine; every Python command runs here
  src/engine/    app.py puts it together; orders.py and venue.py are the path of an order
    confine.py   the kernel's confinement of package code; inside.py runs in there with it
  packages/      packages an agent could have written: a venue and three strategies
apps/e2e/        the whole system locally (`stack`) and the drills in a browser (`test`)
packages/shared/ what the TypeScript apps share: machines, requests, packages, records
packages/kit/    shadcn/ui components and the theme
contracts/       what all of them must agree on: state machines, the manifest's schema
```

A strategy or venue is never added to the platform's code. An agent submits it over MCP (the tool
`guide` says how), the owner approves that exact version, and it runs in a process of its own with
no network, no files and nothing of the engine in sight. What a strategy does during one call is
stored whole or not at all. The packages in `packages/` are examples and test material; they too
are submitted and approved like any other.

## Design rules

- The platform holds no strategy logic. Anything of its own that can be tested without
  starting the framework must be.
- Test behaviour, not units for their own sake. A test drives the code from the outside
  the way production does and asserts what an outsider can observe (an order, a receipt,
  a message, what a restart recovers), and is named for that behaviour. Fakes stand in
  only for the outside world: venue, network, clock. Do not write a test that only
  restates an internal function or a mock's own wiring.
- A strategy is independent: it keeps its own memory and state and decides by itself. What it
  holds and earns is shown as its own report; what a close may trade comes from the venue.
- A venue package describes requests; the engine alone sends them, to the hosts and paths the
  package's manifest names.
- Only a human lifts an emergency stop.
- The frontend, its database and Telegram sit off the path of an order already signed: a failure
  there is reported and never blocks, repeats or breaks it. The engine opens no port; it connects
  out to the frontend.
- One live order at a time. A reprice is cancel, wait for the confirmation, resubmit.
- `DRY_RUN` defaults to true and `TRADING_ENABLED` to false in the code; `apps/engine/fly.toml`
  turns both to real trading, by the owner's decision. There is no demo stage: the first order is
  real.
- One engine, on one machine.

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

## Commands

```
uv sync                             install pinned dependencies
uv run pytest -q                    tests; as root they confine package code as in production
uv run ruff check .                 lint
uv run ruff format .                format
uv run mypy                         types
uv run python -m engine             run the engine (settings: src/engine/config.py)
```

The TypeScript side runs from the repository root with Node 26 and pnpm, on the Vite+
toolchain (`vp`: Vite 8, Rolldown, Vitest, Oxlint, Oxfmt). TypeScript 7 checks types;
Node runs `.ts` files directly, so only erasable syntax is allowed.

```
pnpm install                                   install
pnpm exec vp check                             format, lint, types (`--fix` to fix)
pnpm --filter @sunshine/api test               the back end, on the real Workers runtime
pnpm --filter @sunshine/e2e stack              everything locally, with a stand-in for OKX
pnpm --filter @sunshine/e2e test [file]        the drills in a browser, as root; scripts/drills_for.ts names
                                               those a change needs. No pull request runs them in
                                               CI, by the owner's decision; a release runs all
```

Front end: shadcn/ui's `base-vega` components on Base UI, floating controls of glass
(`apps/console/src/glass`) and what slides under a finger (`apps/console/src/liquid`), in the manner of Linear's phone app. The look comes
from theme variables only; page code holds no colour value. Compare every page side by side, in
screenshots, with its reference, list the differences and fix them before calling it done. The
rules are in `apps/console/DESIGN.md`.

## Git

- Work on v3 branches from `v3` and is merged into it by the owner. Never push to `main`. Small
  commits, conventional-commit messages.
- `v2` is given up and its apps are stopped. The old apps live on `main`, and its `sandbox` and
  `live` branches keep deploying them.
- `v3` is merged into `release` to ship it. A push to `release` starts the **Release** workflow:
  drills, then a human's approval, then the console and the engine, live. Started by hand it can
  leave the drills out (`skip_drills`), only when the owner says so.
- A human approves every deployment in the run; an agent never does. Say which merged pull
  requests a release ships before starting it.
- Each commit passes tests, lint and types. A new feature brings its drill, and a new file its line in
  `scripts/drills_for.ts`.
