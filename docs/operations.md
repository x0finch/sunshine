# Operations

Running the v2 platform day to day. The first setup, step by step, is in
[`docs/v2-setup.md`](v2-setup.md); the signing machine is in [`docs/signer.md`](signer.md).
The platform ships no strategy of its own: every strategy is code a human approved, started
from the console. The old app (`sunshine-live`) lives on the `main` branch and deploys from
there.

## Telegram and heartbeats
- Create a bot with BotFather; note the token and the chat id it should post to, and set
  them as `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` on the engine.
- On healthchecks.io create an `alive` check (period 5 minutes, grace 5 minutes) with its
  alerts on Telegram, and set its URL as `HEARTBEAT_ALIVE_URL`: every warden pings it.

Without these the platform still runs, but every notification only reaches the logs. Set
them before sending real orders. The bot only sends: it takes no commands.

## Deploying
A release deploys the signer, the engine and the console, after its migrations, through
the **Release** workflow; every run waits for a human reviewer in the GitHub environment
`release` (`docs/v2-setup.md`). Migrations are applied by the workflow
(`ops/db/migrate.sh`, which runs `uv run python -m arb.cli migrate`), never at startup.

## Switches

| Variable | Default | Meaning |
|---|---|---|
| `DRY_RUN` | `true` | A warden logs each order and hands nothing to the signer |
| `TRADING_ENABLED` | `false` | Kill switch, read by every warden on every order |
| `ARB_ENV` | unset | `rehearsal` only in `ops/rehearsal`, the one value that allows its stand-ins |

## What the supervisor tells the notification chat
- Every restart of a strategy (重启中): a process exited, its read-only key was refused or its
  heartbeat stopped for two minutes. Its lifecycle waits 5 s, doubling for each restart in the
  last 30 minutes, at most five minutes, then starts it again
  (`contracts/strategy_lifecycle.json`). Each transition is kept in `strategy_transitions`.
- Every request for review of a strategy version (`enable_requests`, written by the
  console), once, with a link to its review page when `CONSOLE_URL` is set. How far it has
  told is kept in `review_notices`, so a restart sends none again.
- Key library checks, receipt chain failures, and what became of each command press.

A warden tells the same chat, named by its strategy, about each fill the signer's receipts
show and each order it refused (the kill switch).

## A strategy's commands from the console (#86)

A strategy's run page has one **操作** menu: the platform's default commands (暂停开仓 or
恢复开仓, and 立刻平仓), then the strategy's own, as it declared them in Telegram's shape
(`contracts/schemas/panel.schema.json`). A press asks for the passkey once over a command
request (`contracts/schemas/command_request.schema.json`), appended to the item store's
`command_requests`; the console checks only that the strategy is live and the command is
declared. The supervisor verifies the passkey itself and holds the press for the approval hold
(`APPROVAL_HOLD_SECONDS`, 10 by default), during which a human can undo it without a signature
(`request_undos`). When the hold ends it writes the press to the main database's
`strategy_commands` for the strategy's warden, which hands it to the code's callback and keeps
its answer there for the run page. The platform judges no command: each order the strategy
places because of one waits for the human's passkey at the signer like any other.

The warden answers the default commands itself unless the strategy declared them: a pause adds
the strategy's row in `strategy_pause` and the warden refuses its opens until a resume removes
it; 立刻平仓 pauses opening and then closes what the strategy holds, one order at a time, **each
close waiting for the human's passkey approval at the signer**. Nothing lets closes through on
one signature. A remote strategy's host answers them the same way.

The tables of before #86 (`pause_requests`, `limit_changes` in the item store;
`strategy_limits`, `strategy_close_requests`, `risk_files` in the main database) keep their rows
as history; no role may write to them any more.

The supervisor appends what became of a request it held to the item store's
`request_outcomes`: `applied`, `refused` with the reason, `undone` or `expired`. The strategy's
run page shows the latest press's outcome, and the strategy's answer, under its menu. It is
display only: nothing reads it to decide anything, and a row that cannot be written changes
nothing.

## The signing machine's state

The platform keeps no trading state of its own: every order waits for a human's passkey at
the signer, whose own tighten-only and HALTED are unchanged (`docs/signer.md`). Only a human
moves it back, with a passkey-signed resume on the console's strategies page ("恢复签名机"),
through its hold.

## Drills (before adding real funds)
- Restart the engine while a strategy holds a position: no duplicate order.
- Stop the machine: the `alive` heartbeat alert must arrive.

## Dashboard
Import `ops/grafana/dashboard.json` into Fly's managed Grafana and set the `app` variable.
Alerts do not depend on Grafana.
