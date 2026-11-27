# Operations

Everything a human has to set up or decide. An agent may deploy the demo app only.

## One-time setup

### OKX
1. Create a sub-account that holds only this strategy's funds, and enable options trading
   on it (otherwise orders fail with error 51198).
2. Demo: switch to Demo Trading and create an API key there. Demo keys are a separate set.
3. Live (later, humans only): create a key with **trade** permission, **withdrawal off**,
   bound to the Fly egress IPs below.

### Neon (PostgreSQL)
Create a project in the Singapore region and copy the pooled connection string with
`sslmode=require`. Migrations run automatically at startup.

### Telegram and heartbeats
- Create a bot with BotFather; note the token and the chat id it should post to.
- On healthchecks.io create two checks and point their alerts at Telegram:
  - `alive`: period 5 minutes, grace 5 minutes.
  - `decision`: period 1 day, grace 1 hour (pinged after each daily decision).

### Fly.io
```
fly apps create sunshine-arb-demo
fly ips allocate-egress --app sunshine-arb-demo -r sin   # IPv4 + IPv6: whitelist both on the OKX key
fly secrets set --app sunshine-arb-demo \
  OKX_API_KEY=... OKX_API_SECRET=... OKX_API_PASSPHRASE=... \
  DATABASE_URL=... TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... \
  HEARTBEAT_ALIVE_URL=... HEARTBEAT_DECISION_URL=... \
  DRY_RUN=true TRADING_ENABLED=false
fly tokens create deploy --app sunshine-arb-demo          # -> GitHub secret FLY_API_TOKEN
```
App names are globally unique; if `sunshine-arb-demo` is taken, change `app` in
`fly.demo.toml`.

The live app is `sunshine-live`. Create it with the **Create live app** workflow, which
reads the `live` environment secret `FLY_ORG_TOKEN` (a short-lived org token from the Fly
dashboard: organization, then **Tokens**). Create the `live` environment with required
reviewers first. Revoke the org token afterwards; the rest of the live setup is manual.

### GitHub
- Repository secret `FLY_API_TOKEN`: the demo deploy token.
- Environment `live` with required reviewers and its own `FLY_API_TOKEN`.
- Branch protection on `main`: require the CI check and code-owner review.

## Switches

| Variable | Default | Meaning |
|---|---|---|
| `DRY_RUN` | `true` | Decide and log, send nothing |
| `TRADING_ENABLED` | `false` | Kill switch read on every order |
| `ARB_ENV` | `demo` | `demo` or `live`; set by the Fly config |

Go-live order on demo: deploy with both defaults, compare three days of decisions with
`scripts/shadow.py --demo --compare`, then `fly secrets set DRY_RUN=false TRADING_ENABLED=true`.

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
fly ssh console --app sunshine-arb-demo -C "python -m arb.cli state"
fly ssh console --app sunshine-arb-demo -C "python -m arb.cli resume --reason '<why>'"
fly apps restart sunshine-arb-demo
```

## Drills (required before M5 sign-off)
- Restart while holding a position: no duplicate order, the day stays decided.
- Stop the machine: the `alive` heartbeat alert must arrive.

## Dashboard
Import `ops/grafana/dashboard.json` into Fly's managed Grafana and set the `app` variable.
Alerts do not depend on Grafana.
