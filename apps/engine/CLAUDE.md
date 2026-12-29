# The engine

`src/app.ts` puts it together and `src/listeners.ts` says who hears of what. The rest is a folder to a subject:

```
store/        what is stored and its machines: store.ts, the bus, what an older engine left (older.ts)
orders/       the path of an order
keys/         the keys the engine keeps, and what it knows of those it does not
versions/     the versions of a package, and which one is current
runs/         strategies running: runs.ts is what the others know; life.ts a process, call.ts one call,
              todos.ts what it is to do, health.ts what the owner hears when it does not work
box/          a package's process: confine.sh is the kernel's confinement, inside.ts runs in there
capabilities/ how a strategy's call reaches a tool, and door.ts, the only way out
owner/        what the owner asked (desk.ts), whether it was he (owner.ts), what he is told (notify.ts)
packages/     strategies an agent could have written, for tests and the drills; submitted like any other
```

## Strategies

- A strategy is never added to the platform's code. It is three files: `manifest.json` (what it uses, its
  state, the actions the engine sends it), `strategy.ts` (a `reducer`) and `page.html`. It runs in a
  process of its own with no network, no files and nothing of the engine in sight.
- It knows the capabilities its `use` named and nothing else of the platform: beside their tools it has
  the time, its own history, a note to the owner and its log. Pausing opening and taking an order back
  are the owner's and the engine's.
- It keeps its own memory and decides by itself. What it holds and earns is shown as its own report.
  What it does during one call is stored whole or not at all.
- One that sees the account or trades fills in no part of an outside address.
- The platform defines no strategy settings and hard-codes no strategy type. Every amount is in the
  strategy's own coin.

## Orders

- The engine checks that the signed request equals the proposal, records it, then sends it once. It asks
  for a new signature only once the old request can no longer be accepted and the order is not there.
- The engine lends a capability its orders (`create`, `on`) and gets one function back, `onOrder`. It is
  woken by `signed` or `look`, does one step and says what follows (`send`, `again`, `end`).
- `orders/orders.ts` knows no capability and keeps what holds for all: stored before it is sent, sent
  once for a signature, when to look again, what a restart does.
- `onOrder` is in memory alone. After a restart a strategy follows its order again from its own state,
  at the action `start`. Nobody follows it in the strategy's place: a strategy taken off while an order
  may be at the exchange stays, or is started again, until it heard how that ended.
- One live order at a time. A reprice is cancel, wait for the confirmation, resubmit.

## The bus

- The store says a changed state once, as it moves it (`store/bus.ts`). Listeners write in the same
  transaction, and one that fails undoes only its own.
- Not on the bus: what is asked before something is done, as whether an order may be sent, and what
  needs an answer, as a call of a capability.

## Keys and the owner

- The platform goes by a secret's `signing` alone: `auto`, the engine keeps it and signs, or `manual`, the
  owner signs on the phone each time. A key that signs by itself may only read, and none may withdraw.
- The engine itself checks the passkey, against a public key in its own configuration, and never takes
  the frontend's word. It opens no port; it connects out to the frontend.
- OKX stops a trade key not bound to an IP after 14 days without use: the engine tells the owner in
  time, and one signed question renews it.
- The frontend, its database and Telegram sit off the path of an order already signed: a failure there
  is reported and never blocks, repeats or breaks it.
- What happened is told as one would say it: who first, then what became of it, in one line with no mark
  between them (`均线卖期权 开仓已成交`); the details go beneath. A test asserts the Chinese text.

## Running

- `TRADING_ENABLED` defaults to false in the code; `fly.toml` turns it on. The first order is real.
- A test or the local stack hands the engine what stands in for the outside (`test/main.ts`).
- One engine, on one machine. As root, its tests confine package code as in production.
