# Operations

Everything a human has to set up or decide. There is one deployed app, `sunshine-live`,
and it runs against the live OKX account. Every deploy needs human approval.

## One-time setup

### OKX
1. Create a sub-account that holds only this strategy's funds, and enable options trading
   on it (otherwise orders fail with error 51198).
2. Create an API key with **trade** permission, **withdrawal off**, bound to the Fly
   egress IPs below.

### Neon (PostgreSQL)
Create a project in the Singapore region and copy the pooled connection string with
`sslmode=require`. Migrations are applied by a human, never at startup: see Deploying.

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
  DATABASE_URL=... TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... \
  HEARTBEAT_ALIVE_URL=... HEARTBEAT_DECISION_URL=...
fly tokens create deploy --app sunshine-live          # -> FLY_API_TOKEN in the GitHub environment
```

### GitHub
- Environment `live` with required reviewers, holding `FLY_API_TOKEN`. Never a repository
  secret.
- Branch protection on `main` and `live`: require the CI check and code-owner review.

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

A release that adds a migration needs it applied before the deploy: with `DATABASE_URL`
pointing at the app's database, run `uv run python -m arb.cli migrate`. An app that finds a
pending migration refuses to start and names it.

## Switches

| Variable | Default | Meaning |
|---|---|---|
| `DRY_RUN` | `true` | Decide and log, send nothing |
| `TRADING_ENABLED` | `false` | Kill switch read on every order |
| `ARB_ENV` | `demo` | `live` on the deployed app (set in `apps/engine/fly.live.toml`); `demo` locally; `rehearsal` only in `ops/rehearsal`, the one value that allows its stand-ins |

Go-live order, all on the live account:
1. Deploy with both defaults (nothing is sent). For a few days compare each decision with
   `python scripts/shadow.py --compare`.
2. Fund the sub-account with a small amount and run
   `fly secrets set --app sunshine-live DRY_RUN=false TRADING_ENABLED=true`. Let it go
   through at least one open and one close or expiry.
3. Add the real funds.

## Advisors on the live app

`apps/engine/config/env/live.yaml` lists rules that only advise. `strategy.trend_options.yaml` checks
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
`apps/engine/config/env/sandbox.yaml`; the simulated venue then settles an option at expiry against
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
listed too, its own page takes the bot instead, since one token allows one poller. What runs there is listed in `apps/engine/config/env/sandbox.yaml`.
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
| Pause / resume opening | after the approval hold; survives restarts; holding and closing continue | no |
| Close now | after the approval hold, buys the position back and pauses opening | yes |
| Halt everything | trading state HALTED, working orders pulled | yes |

Rules:
- Reading (`/status`, `/help`, opening a page, refresh) is open to every member of the
  notification chat `TELEGRAM_CHAT_ID`, and only inside that chat.
- Changing anything (parameters, pause, resume, close, halt, confirming) is for the
  Telegram users in `TELEGRAM_ADMIN_IDS` (comma-separated numeric ids) alone. Unset, it
  falls back to `TELEGRAM_CHAT_ID` when that is a private chat. Other members who press
  a write button get "admins only"; people outside the chat get no answer.
- A parameter can never pass its cap in `apps/engine/config/risk.yaml`; raising a cap needs a deploy.
- Telegram only tightens or undoes an operator's own pause. Leaving HALTED or REDUCING
  still needs the command line below.
- One bot can be polled by one app only: give every deployed app its own bot.
- On the v2 engine, `TELEGRAM_CONTROL=supervisor` moves the bot into the supervisor, once
  for every live strategy, and the built-in strategy's node stops polling. There each
  strategy's page shows the account its warden last published; pause, close and halt are
  rows in the main database (`strategy_pause`, `strategy_close_requests`, the `*` trading
  state) that each warden reads within its next round, so they act at the warden whatever
  the strategy's code does. Parameters are not offered there yet. The supervisor also
  reports every exit of a strategy's process, and a halt after repeated exits, in the
  notification chat.
- The supervisor also tells the notification chat once about every request for review of a
  strategy version (`enable_requests`, written by the console), with a link to its review page
  when `CONSOLE_URL` is set. How far it has told is kept in `review_notices`, so a restart
  sends none again.
- Pause, resume and close wait out the approval hold (`APPROVAL_HOLD_SECONDS`, 10 s by
  default, as for the console's requests) before they take effect (#72). The reply counts
  down with a "↩️ 撤销" button; any operator may press it during the hold, and nothing
  changes. When the hold ends the notification chat hears what was done. Held actions live
  in the process's memory: a restart during the hold drops them, so nothing happens and the
  operator presses again. Halt does not wait: it only stops trading, and its way back is
  the command line.
- Every applied command is written to the `control_log` table, and so are a held action
  (`held`) and its undo (`undone`).

### Pause new positions from the console (#72)

"暂停开仓" and "恢复开仓" on a strategy's page ask for the passkey once over a pause request
(`contracts/schemas/pause_request.schema.json`), appended to the item store's
`pause_requests`. The supervisor verifies the passkey itself, holds the request for the approval
hold, during which it can be undone without a signature (`request_undos`), and then adds or
removes the strategy's row in `strategy_pause`. A pause is refused when the strategy is paused
already and a resume when it is not, before and after the hold. A pause only tightens, so it is
taken for any strategy put live, running or not (crashed, backing off, waiting for a key); its
warden reads it when it starts. A resume needs the strategy running.

### Close now from the console (#72, #77)

The console's 立刻平仓 asks for the passkey once over a pause request with the action
`close` (`contracts/schemas/pause_request.schema.json`), appended to the item store's
`pause_requests`; the console has no write grant on `strategy_pause` or
`strategy_close_requests`. The supervisor verifies the passkey itself and holds it for the
approval hold (`APPROVAL_HOLD_SECONDS`, 10 by default), during which a human can undo it
without a signature (`request_undos`). When the hold ends it pauses the strategy's new
positions and writes a `strategy_close_requests` row; the warden then closes what the strategy
holds, one order at a time, and **each close waits for the human's passkey approval at the
signer** like any other order. Nothing lets closes through on one signature. The pause stays
until a human resumes. Refusals, the hold, an undo and the close are reported in the
notification chat. A remote strategy closes the same way: its host runs the same warden round
(`arb.hosted.remote` calls `follow`, which takes the close requests).

When the supervisor cannot write the pause and the close (the main database unreachable), the
request stays held and is tried again every round until it expires; the chat hears once that it
could not be carried out, and again if it expires unwritten. The same holds for a pause and a
resume. Pause requests are read in their own step of the round, so a failure in the strategy
list or key intake does not hold them up.

The supervisor appends what became of a request it held to the item store's
`request_outcomes`: `applied`, `refused` with the reason, `undone` or `expired`. The strategy's
run page shows the latest request's outcome under its buttons. It is display only: nothing
reads it to decide anything, and a row that cannot be written changes nothing.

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
| 09:30 UTC reconciliation mismatch (the in-process strategies of the current live app only; a hosted strategy keeps its own book and is not reconciled) | HALTED |
| Unexpected error in a callback | HALTED |

Recovery is manual, after the cause is understood, and needs a human's passkey (#48 A4):
open the console's strategies page, where "交易状态" lists each halted or reducing strategy
with its reason, and press "用通行密钥恢复交易". The console writes the signed request to the
item store; the process manager verifies the passkey, checks the state and reason are still
the ones signed for, and holds the request for the approval hold (`APPROVAL_HOLD_SECONDS`, #72),
during which it can be undone without a signature. When the hold ends it checks the state again,
writes ACTIVE and restarts that strategy's warden, which reads the state when it starts; the
strategy's code, stopped while HALTED, is then resumed in its own process
(`arb.hosted.lifecycle`) and reconciles its book with the venue before it decides again. `python -m arb.cli state` still shows the state;
`python -m arb.cli resume` no longer writes and says where to resume.

The signing machine's own tighten-only is resumed the same way ("恢复签名机"), through its
hold; see `docs/signer.md`.

## Drills (before adding real funds)
- Restart while holding a position: no duplicate order, the day stays decided.
- Stop the machine: the `alive` heartbeat alert must arrive.

## Dashboard
Import `ops/grafana/dashboard.json` into Fly's managed Grafana and set the `app` variable.
Alerts do not depend on Grafana.
