# Sunshine

A light trading platform that strategies extend, all of it in TypeScript. The platform gives a strategy
its permissions, sends it actions and stores its state; everything else, its page too, is its own.
The owner signs every trade on their phone and the engine sends it; neither can trade without the
other. The old app (`sunshine-live`, its built-in seller and the validation app) lives on the `main`
branch and deploys from there.

```
data, orders, commands:  human <-> frontend <-> engine <-> exchange
notifications:           engine -> frontend -> Telegram -> human
```

The plan and what is still open are in issue #108.

## Hard rules (override everything else)

1. **TypeScript only.** No Python, by the owner's decision: not in an app, a package, a script or a
   workflow. A dependency is installed at the version in `bun.lock` and its source is never modified.
2. **Never touch secrets.** Do not read, print or commit API keys or passphrases. A trade key is
   opened only on the owner's phone. It is stored locked under a secret that only the owner's
   passkey gives out (the passkey syncs through iCloud Keychain or Google's), so Cloudflare keeps it
   and cannot open it, and the engine never gets it. It may not withdraw; the engine refuses one
   that may. It need not be bound to an IP, by the owner's decision: OKX stops one that is not after
   14 days without use, so the engine tells the owner in time and one signed question renews it. The
   engine holds read-only keys, sealed to it by the page a human typed them on. An agent never
   enters, reads or replaces a key. `.env` stays in `.gitignore`.
3. **A human signs every trade.** There is no exception and no setting for one. The phone signs
   the exact request, and what it shows of the order it reads out of that request itself: with a
   field in it that it does not know, it does not sign. The engine checks that it equals the proposal, records it, then sends it
   once. No answer from the exchange never causes a resend: the engine looks the
   order up, and asks for a new signature only once the old request can no longer be accepted
   and the order is not there. A strategy never calls a trading client; it proposes.
4. **Risk is between the strategy and the owner.** The platform shows exactly what will be sent and
   works out no maximum loss; what an order risks is said by the strategy in its reason, which the
   pages mark as not checked by the platform.
   A close never trades more than the position the exchange holds. The platform sets no limit of its
   own, by the owner's decision: he signs every order and keeps little money at the exchange.
   Everything else about risk belongs to the strategy. Every amount is in the strategy's own coin
   and the platform converts none. It defines no strategy settings and hard-codes no strategy type:
   agents add strategies over MCP, as packages. OKX is built into the engine, by the owner's
   decision, and released with it; another exchange would be too.
5. **The owner controls what runs.** There are three roles: one owner, viewers who only read, and
   agents, who come in over MCP, read, and submit packages. Every endpoint and MCP tool names the
   roles it serves; one that names none serves the owner only, whatever a page shows. Each agent
   has its own name and credential, stored only as a hash and removable on its own. A strategy
   proposes orders with its own identity, never with an agent's.
   What lets more happen needs the owner's passkey: signing an order, putting a package version
   live, rolling one back, adding a key, using a trade key to keep it alive, changing a strategy's
   keys, changing its parameters, sending a command, lifting an emergency stop, adding an agent or a
   viewer. What only stops something does not, so stopping is never held up: rejecting an order or a
   version, banning a version, the emergency stop, removing an agent, a viewer or a key. The engine
   itself checks the passkey, against a public key in its own configuration.
   Package code runs only after the owner has approved that exact
   version, a strategy's page included. That page runs on the phone in a frame of another domain that
   reaches nothing and can only ask; it is taken away before a trade key is typed or opened, and none
   comes back until that is done. Every release needs a human's approval of the GitHub environment
   `release`; an agent never approves one.
6. **Follow the official docs, not memory.** Read the docs of the installed version first. The
   installed `.d.ts` files are the ground truth for signatures.
7. **No merge with failing tests.** Never skip, delete or loosen a test to get green.
8. **Stop and ask when unsure.** List every assumption in the pull request description.
9. **No hard-coded contract numbers.** Multiplier, minimum size and price tick come from
   the exchange's instrument definition.
10. **Reuse before you build.** Before writing any component, check what already exists,
    in this order: Bun and the web platform, then a mature, maintained library. Build your own only when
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
    - The pages are no exception: how the app starts, moves between pages, opens a sheet or takes a
      new version is a machine there too, never an implicit one spread over `useState` flags,
      effects, refs or the browser's history. What is drawn follows from its `state`.
    - Test every state with every event, the ignored ones included.
    - This is about the platform. How a strategy keeps its state is its own affair; the platform
      stores it and does not know what it means.

## Language

- Talk to the maintainer in Chinese, every reply: plain words, one thing per sentence.
- Everything in the repository is English: code, comments, docs, test names, commits.
- Everything the maintainer is shown or sent is Chinese: the console, every Telegram message
  from the platform or a strategy, a strategy's report, its commands and
  their replies, a template's title and description. A test asserts the Chinese text.
- What happened is told as one would say it: who first, then what became of it, in one line with
  no mark between them (`均线卖期权 开仓已成交`); the details go beneath. Nothing shown to the
  maintainer has a middle dot in it, replies to him included.
- What code can say gets no comment. A comment says only what the code cannot: the reason
  behind a non-obvious choice, beside the line that depends on it.
- What a comment can say gets no document. There is no `docs/` directory.
- A step only a human can take is written where the human meets it: a script's output, a
  config file's comment, a page or a message.
- What a change fixed goes in its pull request, never in a file.

## Code

By the owner's decision, in the repository and in every sample shown to him:

- Every name is camelCase, what is stored and sent as much as what is in the code: a field
  (`createdAt`), a machine and its file (`exchangeKey`), its states, effects and guards, the kind of a
  request (`addKey`), an action (`orderEnded`), a column, and what a capability offers a strategy
  (`ctx.okx.readMarket`, never `read_market`). A machine's events are constants, in capitals
  (`NO_ANSWER`). A name somebody else decided stays as they write it: an exchange's field, Telegram's,
  a setting of Wrangler or Fly. So do the names of tables and indexes, of files, and of the MCP tools
  agents call.
- One step to a line, each with a name. What an `await` gives goes into an explaining variable first
  and is used on the next line: never an `await` inside an object, an argument, a condition or a
  chain.
  ```ts
  const price = await priceNow(okx);
  const order = { instrument, side: "buy", size: "1", price };
  ```

## Layout

```
apps/api/        the whole back end: Hono on Workers, D1, sign-in, roles, MCP
apps/console/    the console: TanStack Start built to static files, no server functions
  src/sign/      the three sheets a trade key is typed and used on; they draw, and never hold a key open
apps/engine/     the engine, on Bun
  src/           app.ts puts it together and listeners.ts says who hears of what; the rest is a folder to a subject
    store/       what is stored and its machines: store.ts, the bus, what an older engine left (older.ts)
    orders/      the path of an order
    keys/        the keys the engine keeps, and what it knows of those it does not
    versions/    the versions of a package, and which one is current
    runs/        strategies running: runs.ts is what the others know; life.ts a process, call.ts one call,
                 todos.ts what it is to do, health.ts what the owner hears when it does not work
    box/         a package's process: confine.sh is the kernel's confinement, inside.ts runs in there
    capabilities/ how a strategy's call reaches a tool of a capability
    owner/       what the owner asked (desk.ts), and whether it was he (owner.ts)
    door.ts      the only way out, for each capability to its own addresses
    notify.ts    what the owner is told
                 No folder needs one that needs it: store, then keys and box, orders, versions, capabilities, runs, owner.
  packages/      strategies an agent could have written, for tests and the drills
apps/page/       the frame a strategy's own page runs in, deployed on a domain of its own
apps/e2e/        the whole system locally (`stack`) and the drills in a browser (`test`)
packages/shared/ what all of them share and depends on none of them: machines, requests, records
packages/capabilities/ what strategies use, a folder each: all of OKX is in src/okx, the outside addresses in src/web
  src/okx/       sign.ts     its keys, reading a request out and signing it; the signing page loads this alone
                 format.ts   how it writes requests and answers
                 tools.ts    its tools, each written once: what it takes and gives, which key, and how it is done
  src/           sign.ts and tools.ts list the capabilities; common/ is what all of them are made of
packages/strategy/ what a strategy is: its package and manifest, what its `use` approves, the types it is written against
packages/signing/ all that opens or locks a trade key, from the fingerprint to the sealed envelope; it never leaves the phone unlocked
packages/kit/    shadcn/ui components and the theme
contracts/       what all of them must agree on: state machines
```

A strategy is never added to the platform's code. An agent submits it over MCP (the tool
`guide` says how), the owner approves that exact version, and it runs in a process of its own with
no network, no files and nothing of the engine in sight. It is three files: `manifest.json` (what it uses,
its state, and the actions the engine sends it), `strategy.ts` (a `reducer`) and `page.html`. The engine
reads for it, and only by the tools its `use` names: at an exchange `readMarket`, `readAccount` or both, and
outside addresses one by one, without a key, knowing none of those sites itself. One that sees the account
or trades fills in no part of an outside address, or it could carry what the owner holds away in it.
A stored version the engine cannot read, as one of the time before reducers, never runs: the engine takes
it off when it starts and tells the owner. What a strategy does during one call is
stored whole or not at all. The packages in `packages/` are examples and test material; they too
are submitted and approved like any other.

## Design rules

- Low coupling, high cohesion, high reuse and robustness, by the owner's decision; every design is held
  against all four before it is written and again when it is done.
  - Each part knows only what the one next to it offers, never who is behind it: the engine knows
    capabilities, strategies and orders, and names no exchange and no strategy; an order knows neither.
  - What belongs together stands in one place, and nobody does another's work for it: a strategy follows
    its own orders, a capability says how an order goes at its exchange, the order holds it to being sent once.
  - What is the same for all is written once and used by all. A second exchange, capability or strategy
    is an entry added, never a branch in what is there.
  - What goes wrong is expected and has its place. Whatever comes from outside (a strategy, an exchange,
    an agent, what an older engine stored) is read against a schema where it comes in, and what does
    not fit is refused there, in words its reader understands. A part that fails takes only itself
    down: the others go on, and stopping always works. Nothing is left looking as if it worked: what
    the engine can no longer use, a key or an order stored under names it no longer has as much as a
    strategy, it takes off when it starts and tells the owner. What two lists must agree on the
    compiler holds, or the engine refuses to start; it is never found out at the first order.
- The platform holds no strategy logic. Anything of its own that can be tested without
  starting the engine must be.
- Test behaviour, not units for their own sake. A test drives the code from the outside
  the way production does and asserts what an outsider can observe (an order, a receipt,
  a message, what a restart recovers), and is named for that behaviour. Fakes stand in
  only for the outside world: exchange, network, clock. Do not write a test that only
  restates an internal function or a mock's own wiring.
- A strategy is independent: it keeps its own memory and state and decides by itself. What it
  holds and earns is shown as its own report; what a close may trade comes from the exchange.
- A strategy is a plug-in that uses capabilities (OKX, the web), and all capabilities have the same shape.
  Each is one folder in `packages/capabilities/src`, all of it, by the owner's decision: `tools.ts` is one `capability({…})`,
  its secrets above and its tools beneath, each written once as a plain object, in the words of MCP: `title`, `description`, `inputSchema`, `outputSchema`, `annotations`,
  and with them the secrets it takes and `call`, how it is done. A new one is its folder and a line in each
  list its files are for (`tools.ts`, and `sign.ts` when it takes a secret). A manifest's `use` approves tools
  one to a line, each with its why, and none comes with another; the engine calls all alike.
  A capability knows nothing of the engine, only what it is lent, and says itself where it goes (`origins`).
  The compiler holds one together: a tool names only a secret written above it, is called with what its
  `inputSchema` reads and gives what its `outputSchema` takes, and the engine signs for it only with a
  secret whose `signing` is `auto`.
  What an agent is told of a tool is its `description`, and the types a strategy is written against are
  written from its schemas (`typesOf`), so the guide and `sunshine.d.ts` name no capability. Whether a tool
  does more than read (`readOnlyHint`) the page says where the owner approves it.
- A strategy knows the capabilities it named and nothing else of the platform: beside their tools it has the
  time, its own history, a note to the owner and its log. Whether opening is paused, and taking an order
  back, are the owner's and the engine's.
- An exchange names its own secrets, as many as it has, beside how it signs. What the platform goes by is
  `signing` alone: `auto`, the engine keeps it and signs by itself, or `manual`, the owner signs on the phone
  each time. The names stand in no other part of the platform, and a test runs the engine with an exchange that
  has three. What a key may do the engine judges, the same for all: one that signs by itself may only read,
  and none may withdraw.
- No capability sees a key. It asks for a signature (`on.sign("read", query)`) and gets a signed request; what
  the owner signs is an order, which names its secret (`create({ secret: "trade", … })`) and is sent with
  that key alone. How it is signed its signer says (`SIGNERS` in `sign.ts`),
  which only computes and is written once; beside its tools a capability with secrets says only how a key
  is asked what it may do (`readKeyInfo`).
- The engine lends a capability its orders (`create`, `on`), and the capability hands back one function, `onOrder`.
  It is woken by a message, `signed` or `look`, does one step and says what follows (`send`,
  `again`, `end`), so how an order goes is read in one place, in the capability's file. `orders/orders.ts` knows no
  capability and keeps what must hold for all: stored before it is sent, sent once for a signature, when to
  look again, what a restart does. That function is in memory alone. After a restart a strategy follows its
  order again by what it kept in its own state, at the action `start`, and the order goes on from the
  state it is in. Nobody follows it in the strategy's place: one that is taken off while an order may be at
  the exchange stays, or is started again, until it heard how that ended.
- A state that changed is said once, by the store as it moves it, on the bus (`store/bus.ts`). Who hears of it and
  does something about it (the pages, the owner's messages, a strategy) stands in `listeners.ts`, all of it, so
  what moves a state names none of them. Listeners write in the same transaction, and one that fails
  undoes only its own. Not on the bus: what is asked before something is done, as whether an order may
  be sent, and what needs an answer, as a call of a capability.
- The page that signs finds who reads and signs a request in `SIGNERS`, by the capability's name.
- An exchange's folder alone knows how that exchange writes things and talks to it. The signing page loads
  `sign.ts` and nothing of its other files or of another library, since it opens the trade key there; a test
  holds it to that. The platform imports the two lists and never a capability's folder. `format.ts` says what a
  request or an answer means; `onOrder` in `tools.ts` says what follows. What is written for each product, and how it reads, is kept in tests. How each answer of
  OKX is read is tested against answers it really gave or documents (`test/answers/`); one that was
  read wrongly is added there with its fix.
- All drills are done within two minutes, from the first machine's start to the last
  one's end, by the owner's decision. Each file has a machine of its own, so the slowest decides:
  none takes more than 70 seconds there. A drill shows what only the whole in a browser can; what a
  test of the engine, the back end or `packages/shared` can show goes there. Where a file grows
  past that, cut it up by subject and add the new one to `.github/workflows/drills.yml` and
  `scripts/drills_for.ts`; let time pass on the page's own clock where only the page looks at it.
  Never get there by leaving a drill out or by loosening it.
- Only a human lifts an emergency stop.
- The frontend, its database and Telegram sit off the path of an order already signed: a failure
  there is reported and never blocks, repeats or breaks it. The engine opens no port; it connects
  out to the frontend.
- One live order at a time. A reprice is cancel, wait for the confirmation, resubmit.
- `TRADING_ENABLED` defaults to false in the code; `apps/engine/fly.toml` turns it on, by the owner's
  decision. There is no demo stage and no demo trading: the first order is real.
- What production never uses is not in its code, by the owner's decision: no switch sends the engine to a
  stand-in or lets package code run unconfined. A test or the local stack hands the engine what stands in
  (`apps/engine/test/main.ts`), from outside.
- One engine, on one machine.

## Commands

Everything runs from the repository root. Bun installs, and runs the engine and its tests; the rest
is on the Vite+ toolchain (`vp`: Vite 8, Rolldown, Vitest, Oxlint, Oxfmt) with Node 26. TypeScript 7
checks types; Bun and Node run `.ts` files directly, so only erasable syntax is allowed.

```
bun install                                    install
bunx vp check                                  format, lint, types (`--fix` to fix)
bun run --filter @sunshine/engine test         the engine; as root it confines package code as in
                                               production
bun run --filter @sunshine/shared test         what the apps share, and that every machine is whole
bun run --filter @sunshine/api test            the back end, on the real Workers runtime
bun run --filter @sunshine/page test           the frame, with a page in it that tries every way out
bun run --filter @sunshine/e2e stack           everything locally, with a stand-in for OKX
bun run --filter @sunshine/e2e test [file]     the drills in a browser, as root; scripts/drills_for.ts names
                                               those a change touches
```

Front end: the controls are Liquid Glass, from the library liquid-glass, copied as it is into
`apps/console/src/glass`: use what it has before anything else and never write a control it has. What it
lacks is shadcn/ui's `base-vega` on Base UI. The look comes
from theme variables only; page code holds no colour value. Compare every page side by side, in
screenshots, with its reference, list the differences and fix them before calling it done. The
rules are in `apps/console/DESIGN.md`.

## Git

- Work on v3 branches from `v3` and is merged into it by the owner. Never push to `main`. Small
  commits, conventional-commit messages.
- `v2` is given up and its apps are stopped. The old apps live on `main`, and its `sandbox` and
  `live` branches keep deploying them.
- `v3` is merged into `release` to ship it. A push to `release` starts the **Release** workflow:
  a human's approval, then the console and the engine, live.
- The drills run only on a pull request with the label `rehearsal`, and not before a release, by the
  owner's decision. An agent does not run them, here or by that label, before a commit or a pull
  request either, unless there is a real need: something only they can show, that is likely to be
  broken. Then it runs the one file that shows it, and says why.
- A human approves every deployment in the run; an agent never does. Say which merged pull
  requests a release ships before starting it.
- Each commit passes tests, lint and types. A new feature brings its drill, and a new file its line in
  `scripts/drills_for.ts`.
