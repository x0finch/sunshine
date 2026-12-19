# Operations

Everything a human has to set up or decide. There is one deployed app, `sunshine-live`,
and it runs against the live OKX account. Every deploy needs human approval.

## One-time setup

### OKX
1. Create a sub-account that holds only this strategy's funds, and enable options trading
   on it (otherwise orders fail with error 51198).
2. Create an API key with **trade** permission, **withdrawal off**, bound to the Fly
   egress IPs below.

### Store (SQLite on a Fly volume)
State and history live in `/data/sunshine.db` on the volume `sunshine_data`
(`DATABASE_PATH`, set in `fly.live.toml`). Create the volume once, before the first
deploy that mounts it; migrations run automatically at startup:

```
fly volumes create sunshine_data --app sunshine-live --region sin --size 1
```

Fly snapshots the volume daily and keeps 30 days (`snapshot_retention`); a snapshot may
miss the last hours. The app still accepts `DATABASE_URL` (PostgreSQL) when
`DATABASE_PATH` is unset; that was the store until 2026-12.

### Telegram and heartbeats
- Create a bot with BotFather; note the token and the chat id it should post to.
- On healthchecks.io create two checks and point their alerts at Telegram:
  - `alive`: period 5 minutes, grace 5 minutes.
  - `decision`: period 1 day, grace 1 hour (pinged after each daily decision).

Without these the service still runs, but every notification only reaches the logs. Set
them before sending real orders.

### Fly.io
```
fly ips allocate-egress --app sunshine-live -r sin   # IPv4 + IPv6: whitelist both on the OKX key
fly secrets set --app sunshine-live \
  OKX_API_KEY=... OKX_API_SECRET=... OKX_API_PASSPHRASE=... \
  TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... \
  HEARTBEAT_ALIVE_URL=... HEARTBEAT_DECISION_URL=...
fly tokens create deploy --app sunshine-live          # -> FLY_API_TOKEN in the GitHub environment
```

### GitHub
- Environment `live` with required reviewers, holding `FLY_API_TOKEN`. Never a repository
  secret.
- Branch protection on `main` and `live`: require the CI check and code-owner review.

### Copying the PostgreSQL history in

The old Neon database holds the history from before the move: decisions, fills, equity
snapshots, risk events, orders sent and the control log. Copy it into the running app's
store once Neon answers again (a Free-plan project whose compute hours ran out refuses
every connection until its next billing period, or until it is upgraded):

```
fly secrets set --app sunshine-live DATABASE_URL=...      # the Neon URL; restarts the app
fly ssh console --app sunshine-live -C "python -m arb.runtime.start arb.cli backfill"
fly secrets unset --app sunshine-live DATABASE_URL
```

`arb.runtime.start` runs the command as the app user, so it leaves no root-owned file on
the volume. It prints, per table, the rows read, inserted and kept. Rows the app already
wrote win (a decision day or snapshot time it holds is kept), and everything goes in one
transaction or not at all. The control state (trading state, overrides, pauses, the
parameters an open position was opened with) is not copied: the running app owns it. A
second run of the same source is refused.

## Deploying
Deploys follow branches; `main` deploys nothing.

| Branch | Deploys | How it moves |
|---|---|---|
| `sandbox` | `sunshine-sandbox` | fast-forward to a commit on `main`: `git push origin origin/main:sandbox` |
| `live` | `sunshine-live` | a pull request from `main` into `live`, approved by a human |

The version in the start-up message is the branch name and the commit. Live deploys are
refused from 08:55 to 09:20 UTC, while the daily decision is being executed; re-run the
workflow afterwards, or start it by hand on `live` with `force` (Actions → Deploy live →
Run workflow) for a fix that cannot wait. Either way the run waits for approval in the
`live` environment.

## Switches

| Variable | Default | Meaning |
|---|---|---|
| `DRY_RUN` | `true` | Decide and log, send nothing |
| `TRADING_ENABLED` | `false` | Kill switch read on every order |
| `ARB_ENV` | `demo` | `live` on the deployed app (set in `fly.live.toml`); `demo` locally |

Go-live order, all on the live account:
1. Deploy with both defaults (nothing is sent). For a few days compare each decision with
   `python scripts/shadow.py --compare`.
2. Fund the sub-account with a small amount and run
   `fly secrets set --app sunshine-live DRY_RUN=false TRADING_ENABLED=true`. Let it go
   through at least one open and one close or expiry.
3. Add the real funds.

## Advisors on the live app

`config/env/live.yaml` lists rules that only advise. `strategy.trend_options.yaml` checks
once a day at 09:05 UTC and, about nine times a year, sends a Telegram message: either
which option to buy and how many, or that the trend turned but options are too dear.
It never orders anything; see `docs/strategies/trend-options.md`. Its daily verdict is in
the log as `trend {...}`.

## Validation environment (`sunshine-sandbox`)

**Switched off on 2026-12-03.** The app is scaled to zero machines and a push to the
`sandbox` branch keeps it there (`deploy-sandbox.yml`). What follows describes it as it
ran; to run it again, restore the deploy step in that workflow and push `sandbox`.

Same image, `ARB_ENV=sandbox`: live market data, simulated execution, no key that can
place an order.
It runs the Polymarket paper strategy only (maintainer decision, 2026-12-02). The live
option-selling strategy can run here too on a simulated account, through the same gate,
router and daily cycle as live, by adding back its `okx` venue and strategy entry in
`config/env/sandbox.yaml`; the simulated venue then settles an option at expiry against
the last index price within a minute (`runtime/settlement_index.py`), with no exercise
fee or margin modelled.
It redeploys on every push to the `sandbox` branch (`deploy-sandbox.yml`). One-time setup by a human:

```
fly apps create sunshine-sandbox
fly tokens create deploy --app sunshine-sandbox      # → FLY_API_TOKEN in the GitHub environment `sandbox`
```

The Polymarket strategy needs reference prices, and the venue's price stream needs API
credentials. Create them from a new wallet that never holds funds, keep its private key
off the app, and set only the three derived values:

```
fly secrets set --app sunshine-sandbox \
  POLYBOLT_API_KEY=… POLYBOLT_API_SECRET=… POLYBOLT_API_PASSPHRASE=…
```

The feed asks for Chainlink prices, the source the markets resolve on. The venue's docs
say those need `CHAINLINK_API_KEY` as well (the value labelled Username under Data Streams
in the Chainlink app); on 2026-12-01 they were served without it. If the server starts
demanding the key and none is set, prices come from Pyth, which is close but not the same
number, and the log says so. Without the three values the strategy places nothing and
says so once in the notification chat.

Optional: `fly secrets set --app sunshine-sandbox TELEGRAM_BOT_TOKEN=… TELEGRAM_CHAT_ID=…`
for notifications and an hourly result line. Give it its own bot, never the live one:
Telegram hands a bot's messages to a single poller, so a shared bot would take commands
away from the live app. The sandbox bot is read-only: `/status`, and the button under each
notice, show every paper strategy's page (is the reference price arriving, this window's
strike and position, results since start, the last five settled trades) in the
notification chat and, for the ids in `TELEGRAM_ADMIN_IDS`, in a direct message. A paper
strategy publishes its page through `shared.services().board`. If an option seller is
listed too, its own page takes the bot instead, since one token allows one poller. What runs there is listed in `config/env/sandbox.yaml`.
Results: `arb_paper_*` metrics and the `pm_updown {...}` log lines (`order`, `fill`,
`no_fill`, `settled`). After a restart the strategy needs about 12 minutes of prices
before it trades, and results are counted from the restart.

## Telegram control

The bot that sends notifications also takes commands, by long polling: no inbound port is
opened. Send `/status` (or pick it from the bot's menu) and use the buttons under the
reply. With one strategy that reply is the strategy's page; with several it is an overview
with one button per strategy. Pressing a button rewrites the page in place. Decision and
fill notifications carry a single button that opens the same page.

| Action | Effect | Second press needed |
|---|---|---|
| Parameter buttons, `/set <param> <value>`, `/reset <param>` | applies from the next open; the open position is untouched | only when the change adds risk |
| Pause / resume opening | survives restarts; holding and closing continue | no |
| Close now | buys the position back at once and pauses opening | yes |
| Halt everything | trading state HALTED, working orders pulled | yes |

Rules:
- Reading (`/status`, `/help`, opening a page, refresh) is open to every member of the
  notification chat `TELEGRAM_CHAT_ID`, and only inside that chat.
- Changing anything (parameters, pause, resume, close, halt, confirming) is for the
  Telegram users in `TELEGRAM_ADMIN_IDS` (comma-separated numeric ids) alone. Unset, it
  falls back to `TELEGRAM_CHAT_ID` when that is a private chat. Other members who press
  a write button get "admins only"; people outside the chat get no answer.
- A parameter can never pass its cap in `config/risk.yaml`; raising a cap needs a deploy.
- Telegram only tightens or undoes an operator's own pause. Leaving HALTED or REDUCING
  still needs the command line below.
- One bot can be polled by one app only: give every deployed app its own bot.
- Every applied command is written to the `control_log` table.

A strategy page shows two sets of values: what the open position was opened with
(recorded at each open) and what the next open will use. A parameter whose set value
differs from the one in use is marked until the next open picks it up; the decision
notice for that open lists the values it ran with.

A new strategy registers a `StrategyControl` with its list of `Tunable`s; commands,
buttons and `/help` then cover it without further changes.

## Trading state

The service moves itself only towards safety: `ACTIVE → REDUCING → HALTED`.

| Trigger | New state |
|---|---|
| Margin ratio under the halt line | REDUCING, and the position is bought back at once |
| Position floating loss over the emergency limit | REDUCING, and the position is bought back at once |
| Daily equity drop over the limit | HALTED |
| 09:30 UTC reconciliation mismatch | HALTED |
| Unexpected error in a callback | HALTED |

Recovery is manual, after the cause is understood:
```
fly ssh console --app sunshine-live -C "python -m arb.cli state"
fly ssh console --app sunshine-live -C "python -m arb.cli resume --reason '<why>'"
fly apps restart sunshine-live
```

## Drills (before adding real funds)
- Restart while holding a position: no duplicate order, the day stays decided.
- Stop the machine: the `alive` heartbeat alert must arrive.

## Dashboard
Import `ops/grafana/dashboard.json` into Fly's managed Grafana and set the `app` variable.
Alerts do not depend on Grafana.
