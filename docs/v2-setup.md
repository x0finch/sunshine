# v2 setup: the steps only a human can take

Everything here handles a key, a password or an approval, so an agent does not do it.
Work through it in order. The whole path can be rehearsed locally first, with throwaway
keys and a fake OKX: see `ops/rehearsal/run.sh`. It plays every part from the deploy
images: the human in a browser with a virtual passkey adds keys to the key library, starts the
option seller from its template and enables it on demo with its two keys; the seller, confined,
takes over the put its subaccount already holds as its own on its first start. Then an outside
agent, working only through the console's MCP endpoint with a token the human issues, proposes
a hosted strategy (the example below) and a remote one; the human enables both with their keys
and approves every order they send with the passkey. The human pauses, resumes and sets a limit
on the parameter page, then closes the seller's position with 立刻平仓: opening pauses and
each close waits for the passkey. Then come the refusals: a request id reused for another
order, a close larger than the position held (the gate refuses it; the signer would too), an
order on an instrument id with the framework's venue suffix (the stand-in venues, like OKX,
refuse any id they do not list), a code version never approved (it never runs), and the
revoked token. The hosted node meets a stand-in venue behind its egress proxy
(`HOSTED_STAND_IN_VENUE=1`) and the gates read the fake OKX (`OKX_REST_BASE_URL`). Each of these is
allowed only with `ARB_ENV=rehearsal`, a value nothing but the rehearsal uses: with any
other value, or none, the supervisor refuses to start and the egress proxy refuses to serve
a stand-in. The supervisor logs the ones in use at start (`rehearsal stand-ins: …`).

## What runs where

| Fly app | Image | Holds | Reaches |
|---|---|---|---|
| `sunshine-engine` | `apps/engine/Dockerfile.v2` | supervisor: master key, intake key, read-only keys (memory only) | databases; OKX through its children |
| `sunshine-signer` | `apps/signer/Dockerfile` | trade keys (encrypted, in its own database), master key, intake key, receipt key | item store, its own database, OKX |
| `sunshine-console` | `apps/web/Dockerfile` | login sessions; only ciphertext of keys | main database (as `arb_console`), item store (as `item_console`) |

The console and the engine share no port and call each other in neither direction: they
hand over through the main database and the item store only (decision D12). The engine
listens on no port for the console; it needs no private network to it, and the console
needs none to the engine.

The supervisor starts one live node per strategy a human put live on the console's **策略**
(strategies) page, each with only its own read-only key and item signing key. Adding, changing, putting live and
taking off a strategy needs no deploy (section 6).

## 1. Generate the machine secrets

On your own computer, not on a shared machine, with no checkout of this repository needed:
download `ops/keys/sunshine-keys.sh` and run `bash sunshine-keys.sh`. It needs OpenSSL 3
(on a Mac, `brew install openssl` first), writes no file and makes no network call. It prints,
grouped by app, the name and value of every secret it generates:

- the two intake keypairs (the signer's and the supervisor's): private halves for the signer
  and the engine, public halves for the console;
- the two master keys;
- the receipt key seed for the signer and its public key for the engine;
- the console's session secret.

The console's pages show no check of these keys. Its code reaches the browser from the
console itself, so a console taken over could show any value while sealing to another key, or
read an exchange key as you type it. The defence against that is on the exchange: a trade
key without Withdraw, bound to the signer's egress IP, and a read-only key bound to the
engine's, which the signer and the supervisor check with OKX before they keep a key (section
6). A key read off a console taken over is then of no use anywhere else. "No other component,
the web layer included, ever sees a plaintext key" holds only while the console is not taken
over.

## 2. Databases

A human creates the three databases. The workflow **Release** (`.github/workflows/release.yml`, #50) does the rest on every release: all CI checks, then the migrations, then a deploy of the signer, the engine and the console, in that order.

1. Create three PostgreSQL databases: the main database, the item store and the signer's own.
   - Keep them separate.
   - Put the signer's own on another server than the item store where the platform allows it. Restored from a backup together with the item store, it would no longer notice a rolled-back receipt chain.
2. In GitHub, create the environment `release` (the one releases deploy from):
   - require a reviewer, and limit it to the release branches;
   - give it the secrets `MAIN_DB_ADMIN_URL`, `HANDOFF_DB_ADMIN_URL` and `SIGNER_DB_ADMIN_URL`: each database's owner address, direct, not pooled (on Neon: Connect, the database's owner role such as `neondb_owner`, connection pooling off, so the host has no `-pooler`). Neon refuses a password given as a SCRAM verifier; `ops/db/roles.py` then sends it in clear over TLS and says so in the log;
   - give it `FLY_TOKEN_ENGINE`, `FLY_TOKEN_SIGNER` and `FLY_TOKEN_CONSOLE`: a deploy token of each app (`fly tokens create deploy -a <app>`).

   No app holds an owner address.
3. Run **Release** (Actions, Run workflow) and approve it. GitHub's reviewer approval is the human's approval of a deploy here, not a passkey signature (maintainer's decision). Its migration step runs `ops/db/migrate.sh`, which:
   - applies the item store, signer and main migrations, then the console's schema `web` as its own role `console_owner`, which can log in only while they run;
   - gives every component role that cannot log in yet a login and a random password;
   - stages each resulting URL as a secret of the app that uses it (`fly secrets import --stage`, so nothing restarts):

| App | Secret | Role and database |
|---|---|---|
| `sunshine-engine` | `SUPERVISOR_DATABASE_URL` | `arb_supervisor` on main |
| `sunshine-engine` | `DATABASE_URL` | `arb_strategy` on main |
| `sunshine-engine` | `ITEM_STORE_SUPERVISOR_URL` | `item_supervisor` on the item store |
| `sunshine-engine` | `ITEM_STORE_ENGINE_URL` | `item_engine` on the item store |
| `sunshine-signer` | `ITEM_STORE_URL` | `item_signer` on the item store |
| `sunshine-signer` | `SIGNER_DB_URL` | `signer_state` on its own database |
| `sunshine-console` | `MAIN_DATABASE_URL` | `arb_console` on main |
| `sunshine-console` | `ITEM_STORE_URL` | `item_console` on the item store |

   Nobody sees a password: it goes from the run to the app's secrets, masked in the log.
4. The same run then deploys the three apps, and each deploy takes up the secrets staged for it. The first time, finish sections 3–5 before running it, except the approval passkey, which is registered on the console once it runs. Until it is configured the signer and the engine start and refuse every approval (the signer says so in Telegram). Then register it on the console and give it to both: `APPROVAL_PASSKEY` on the engine (setting a secret restarts it) and `passkey` in the signer's `signer.json`, followed by a restart of the signer. Deploys are refused from 08:55 to 09:20 UTC, unless the run is started with `force`.

Running it again applies only new migrations. It never changes the password of a role that can already log in, so a running app keeps working. A password reaches the database server only as a SCRAM-SHA-256 verifier computed on the runner, so neither the server nor its statement log holds it in clear. If staging fails for an app, the run takes back the logins of every app whose URLs were not staged, and only those; the next run hands those apps new passwords.

**A lost URL.** If a run dies after giving a role its login and before staging or taking it back, the role can log in but no app holds its URL. Later runs skip it and say so ("skipped <role>: it can already log in"). They cannot tell this case from a role that works. When an app cannot connect as its role, take the login back as the database's owner, then run **Release** again:

```
ALTER ROLE <role> NOLOGIN PASSWORD NULL;
```

**What the `release` environment can do, and what defends it.** Whoever gets a run of **Release** approved in this environment can:
- deploy any image to the three apps, the signing machine included;
- set the apps' secrets;
- read the three databases' owner addresses.

Every other limit in this document sits below that. A GitHub reviewer's approval of the environment is the human approval of a deploy (the maintainer's decision), not a passkey signature. These are the whole defence:

| Protection | Today |
|---|---|
| The environment requires a reviewer (the maintainer) | to be set up with the environment |
| Only release branches may use it | to be set up with the environment |
| `.github/` is owned by the maintainer in CODEOWNERS, so a change to the workflow needs their review | in place |
| Branch protection that enforces CODEOWNERS review on the release branches | to be checked by the maintainer |
| Each Fly token is a deploy token of one app (`fly tokens create deploy -a <app>`), not an organization token | to be set up with the secrets |
| The maintainer's GitHub account uses a passkey or a second factor | to be checked by the maintainer |
| The owner addresses are set only on the two steps that need them (migrate, take-back), not on the job, so installs and actions run without them | in place (`release.yml`) |
| Every third-party action in `release.yml` is pinned by commit, so a moved tag changes nothing | in place (`release.yml`) |
| The lockfiles (`pnpm-lock.yaml`, `apps/engine/uv.lock`) fix every dependency that runs with the owner addresses: `migrate.sh` runs `pnpm` and `uv run` with them present, so a dependency change is a change to what reads them, reviewed as one | in place; dependency updates need that review |

What each role may do:
- `item_console` reads items, receipts, approvals, registrations and order requests, and may only append approvals, registrations, key requests and order requests. It cannot write an item or a receipt, or change or remove any row.
- `arb_strategy` (the strategy processes) reaches the risk state and the rows beside the order path only. It cannot reach the strategies, their sealed keys, manifests and code, or the console's schema.
- `arb_console` reads the strategies, manifests, code, settings, enable requests, the public columns of `strategy_secrets` (never `sealed`), the accounts, and the risk files the supervisor publishes from the release (`risk_files`). It may only append what agents submit, and can change or remove none of the engine's rows. In its own schema it also appends your rejections (`web.rejection`), which no other role can read and no role can change or remove.
- `signer_state` alone reaches the signer's tables. No other role, the item store's included, can connect to or read them.

The signer uses LISTEN, so its item store URL must be the direct (non-pooled) address.

## 3. Console (`sunshine-console`)

Secrets: `MAIN_DATABASE_URL` (main database as `arb_console`), `ITEM_STORE_URL` (item store
as `item_console`), `BETTER_AUTH_URL` (its public URL), `BETTER_AUTH_SECRET`,
`SIGNER_INTAKE_PUBLIC_KEY`,
`SUPERVISOR_INTAKE_PUBLIC_KEY`. **Release** deploys it (section 2); the command in `apps/web/fly.toml` deploys it by hand.

Optional: `APPROVAL_HOLD_SECONDS` (10 by default), the same value as the engine's and the
signer's `approval_hold_seconds`. The console only estimates the hold with it: on a run page a
pause, resume or close counts it down, and then says 等待签名机 or 等待引擎 until the signer
and the supervisor record what became of the request (`request_outcomes`). If it differs, the
countdown is wrong; the hold itself is not.

Removed in this version: `ENGINE_URL`, `ENGINE_CONTROL_TOKEN`, `WEB_DATABASE_URL` and
`WEB_DATABASE_OWNER_URL` on the console; `CONTROL_DATABASE_URL`, `ENGINE_CONTROL_TOKEN`,
`ENGINE_CONTROL_HOST`, `ENGINE_CONTROL_PORT` and `REMOTE_SOCK_DIR` on the engine. Unset them
(`flyctl secrets unset ...`); they are read by nothing.

There is no email or password. Open the console right after its first deploy: a console
nobody has set up shows **创建通行密钥** (create passkey). The passkey you create is the only one
that can ever sign in to it (the database refuses a second); you are signed in at once. The
page then shows the same passkey's `APPROVAL_PASSKEY` value (with `rpId` and `origin` taken
from the address you opened the console at) and a copy button. Copy it before you leave the
page, which does not show it again, and set it as the secret `APPROVAL_PASSKEY` on both
`sunshine-engine` and `sunshine-signer`: the console signs you in with the passkey it
registered, never with that secret, and only the engine and the signer read it. After that
the console offers only **用通行密钥登录** (sign in with passkey). Its **通行密钥** page shows the
credential id the engine and the signer each have, and 已设置 when they agree. To change the
passkey, delete the row of `web.passkey` as the schema's owner and set the console up again:
it offers the new value then.

Do this right after the first deploy: until a passkey is registered, whoever opens the
console first registers it. If the page already says it is set up and you did not do it,
delete the row of `web.passkey` as the schema's owner and register again. An old account
from the email sign-in of earlier versions can no longer sign in.

Optional settings: `MCP_REQUESTS_PER_MINUTE` (60) and `MCP_ORDER_REQUESTS_PER_MINUTE` (6),
the most one agent may send over MCP; see "Connecting an agent" below.

**When the console sleeps.** `apps/web/fly.toml` lets Fly suspend the console's machine after a
few idle minutes (`auto_stop_machines = "suspend"`) and resume it on the next request, which
takes well under a second. Suspend needs a machine of at most 2 GB with no swap and no
schedule, and one updated since June 2024; a machine made before that is brought up to date
with `fly machine update <id> --yes`. A deploy discards the suspended state, so the first
request after one waits for a full start of several seconds. A browser that has opened the
console before shows the page outline and 正在唤醒服务器 (waking the server) during such a
start, and the page itself once the server answers; this comes from a small service worker
(`apps/web/public/sw.js`) that handles page loads only, keeps nothing, and leaves `/api/`
alone. To retire it, replace `sw.js` with one that calls `self.registration.unregister()`
rather than deleting it, or browsers keep the old one.

## 4. Engine (`sunshine-engine`)

1. Secrets: `SUPERVISOR_DATABASE_URL` (main database as `arb_supervisor`),
   `DATABASE_URL`
   (main database as `arb_strategy`, for the strategy processes: wardens, remote hosts'
   relays, the built-in strategy's live node; never the owner), `ITEM_STORE_SUPERVISOR_URL` (as
   `item_supervisor`), `ITEM_STORE_ENGINE_URL` (as `item_engine`), `SUPERVISOR_MASTER_KEY`,
   `SUPERVISOR_INTAKE_KEY`, `APPROVAL_PASSKEY` (JSON: `credentialId`, `publicKeySpki`,
   `rpId` = the console's host name, `origin` = its URL),
   `SIGNER_RECEIPT_PUBLIC_KEY`, plus the existing Telegram and heartbeat values. Optional:
   `APPROVAL_HOLD_SECONDS`, how long the supervisor holds a passkey-approved pause, resume or
   close, and Telegram's pause, resume or close, before it acts (10 by default; keep it equal
   to the signer's `approval_hold_seconds`). A strategy node that polls the bot itself reads
   the same variable.
   `CONSOLE_URL`, the console's public address (`https://sunshine-console.fly.dev`, the same
   as its `BETTER_AUTH_URL`), is set in `apps/engine/fly.v2.toml` `[env]`: it is not a secret.
   When an agent asks for a strategy version to be reviewed (MCP `request_enable`, or the
   console's 从模板新建), the supervisor sends one Telegram message naming the strategy, its
   title and who submitted it, with a link to `<CONSOLE_URL>/manifest/<hash>`. Without it the
   message goes out without the link, and the supervisor says so once at start.
2. **Release** deploys it (section 2); the command in `apps/engine/fly.v2.toml` deploys it by hand. It starts with no strategy running.

## 5. Signer (`sunshine-signer`)

1. The signer has no volume and no config file, and no environment of its own: each
   strategy is demo or live as you choose when you enable it, and one signer serves both.
   Once you have a passkey (step 3), set the secret `APPROVAL_PASSKEY` to the same JSON as on the engine;
   until then the signer runs and refuses every approval. It has no limits of its own: a
   strategy's limits are the engine's risk gate's, set on its parameter page within
   `config/risk*.yaml`. The signer verifies, says in one Telegram sentence what it received,
   waits for your passkey approval of every order, and keeps one floor: a close never trades
   more than the position the venue holds (`docs/signer.md`).
2. Secrets: `ITEM_STORE_URL` (as `item_signer`, direct address) and `SIGNER_DB_URL` (its own
   database as `signer_state`), both staged by **Release**; `SIGNER_MASTER_KEY`,
   `SIGNER_INTAKE_KEY`, `SIGNER_RECEIPT_KEY_SEED`, optionally `SIGNER_HEARTBEAT_URL`.
3. Optional: bind the trade keys to the signer's IP. Without it, add trade keys bound to no IP
   at OKX; the signer takes them and the console shows them as 未绑 IP. Such a key can be used
   from anywhere if it leaks, and OKX deletes one after 14 days without use. To bind: give the
   signer a static egress IP (`fly ips allocate-egress --app sunshine-signer -r sin`, Fly's
   documentation on egress IPs), then set `SIGNER_EGRESS_IPS` on the signer to its IPv4 address
   (more than one: comma-separated), for example `flyctl secrets set -a sunshine-signer
   SIGNER_EGRESS_IPS=203.0.113.7`. It is not a secret; a Fly secret is simply where the
   signer's other settings already are. From then on a trade key must be bound at OKX to
   exactly these addresses, no more and no fewer, or the signer refuses it, and keys bound to
   no IP are refused at their next re-check (`docs/signer.md`, "The key library"). Change it,
   and rebind the keys at OKX, whenever the egress IP changes. **Release** deploys it (section
   2); the command in `apps/signer/fly.toml` deploys it by hand.
   `CONSOLE_URL`, the console's public address, is set in `apps/signer/fly.toml` `[env]` (not a
   secret): a pending order's Telegram message then ends with a link to
   `<CONSOLE_URL>/approve/<item id>`, where you approve it with the passkey. Without it the
   message has no link, and the signer says so once at start on standard error.
4. The signer's own Telegram bot (`docs/signer.md`, "Telegram"). In Telegram, ask
   @BotFather for a new bot (`/newbot`); it is the signer's alone, never the engine's.
   Create a private group or use a direct chat with the bot, send it one message, and read
   the chat id and your own numeric user id from `https://api.telegram.org/bot<token>/getUpdates`
   in your browser. Turn on two-step verification for your Telegram account. Then set the
   secrets `SIGNER_TELEGRAM_TOKEN`, `SIGNER_TELEGRAM_CHAT_ID` and `SIGNER_TELEGRAM_USER_ID`
   (only that user's taps on the buttons count), and allow `api.telegram.org` outbound from
   the signing machine. Without the token or chat id the signer runs and logs to standard
   error only; it says so once at start. Expect `签名机已启动` in the chat after a deploy.
5. The hold (`approval_hold_seconds`, 10 s) is how long every approved item and
   registration waits before it takes effect, so you can undo the approval.
   Only a deploy changes it. The console needs no copy of it: the signer writes a `held`
   receipt that says when the hold ends, and the console shows 已批准 · 持有期内 with that
   time until the next receipt (`applied`, `undone` or `refused`).

## 6. Strategies and exchange keys

A strategy is its manifest: a name (id), a title and description, and for a strategy whose
code runs on the service, that code. Everything else is decided where it is decided: demo or
live and its two keys when you enable it, its limits on its parameter page. The option seller
is started from its template; any other strategy is proposed by an agent (below). Both are
manifests, enabled the same way.

**Keys first.** In OKX, for each subaccount a strategy will trade on, create two API keys: a
trade key with Read and Trade only (no Withdraw), bound to the signer's egress IP (or to no
IP, section 5), and a read-only key with Read only. On the console's **密钥** (keys) page,
**添加密钥** opens a dialog: choose the permission (权限: trade or read-only), optionally give
it a name, paste the key and approve with your passkey. The key is encrypted in your browser, a trade key
to the signer and a read-only key to the supervisor, and is never shown again. Each holder
asks OKX about the key and refuses one of the main account, one that can withdraw, a trade
key that cannot trade or is not bound as section 5 says, and a read-only key that can trade
(`contracts/README.md`, "Key library"). The page reads again by itself every few seconds while
a key waits for its holder (for up to three minutes, and only while the tab is shown). A key
without a name you typed shows its note at OKX once its holder has checked it, before that a
short form of its id. The page groups the keys by the subaccount's UID, as OKX reported it, and
shows each key's environment (模拟盘 or 实盘: its holder asks OKX's live
endpoint first and the demo one when live answers 50101), its state, and the strategy it
serves. A refusal is shown with its reason. **重命名** in a key's **⋯** menu, or in a
group's heading, names the key or the subaccount: a label on this console only, with no
passkey, that no holder sees. A named subaccount is shown by its name with its UID beside it,
here and wherever the console shows a strategy's subaccount. Start with demo-trading keys.

**A new strategy.** On the console's **策略** (strategies) page, **新建策略** (new strategy)
opens the template form in a dialog (**从模板新建**, new from template). It takes the
strategy's id (策略 ID), a title (标题) and a description (说明); the template fills in the
code. **提交审核** stores the template's code and the manifest in the main database, as
submitted by you, and opens the manifest's review page.

**Enabling.** Within a few seconds the supervisor makes the strategy's item key and the
review page offers **启用** (enable). Read the page (below), then press it. The dialog asks for:

- **盘别**: demo (模拟盘) or live (实盘);
- **交易密钥**: a trade key of that environment from the library that serves no other
  enabled strategy;
- **只读密钥**: a read-only key of the same subaccount (the list offers only those);

and shows the **子账户** both belong to. The subaccount a strategy trades on is the one
its keys belong to; one subaccount serves one enabled strategy at a time. **用通行密钥启用**
(or **用通行密钥启用实盘**) signs the enable with your passkey. The signer and the supervisor
each verify it, ask OKX again about their key (its permissions, bound IPs and that it is of
that UID), and the signer holds the registration like any approval before it trusts the
strategy's item key. Its Telegram sentence names the strategy, the environment, the manifest's
and the code's short codes, the trade key's fingerprint and the UID. The supervisor then
starts the strategy with its read-only key.

**Limits.** A running strategy's **参数** (parameters) tab lists the risk gate's limits a human
may set: 卖出名义价值上限 (`max_leverage`), 每日新开仓次数 (`max_open_cycles_per_day`),
每日开仓单数 (`max_orders_per_day`, opening orders only) and 卖价低于标记价上限
(`max_sell_discount_to_mark`). Each shows its cap, the value of
`config/risk.yaml` in the release, and the value in force. A lower value applies at once with
no passkey; raising one, never above its cap, needs your passkey and its hold. The risk gate
applies the lower of the value in force and the cap. A new enable starts from the caps. No
value set here can keep a close back, so a lowering never strands a position: 每日开仓单数
counts and limits opening orders only, and a close (the strategy's own or the warden's forced
close) is priced against `max_buy_premium_to_mark` of `config/risk.yaml` alone, which the page
does not offer.

**下线** (take off), in the strategy's **⋯** menu on **策略**, asks for confirmation in a dialog;
its **用通行密钥下线** (take off with passkey) revokes the item key at the
signer, which cancels the strategy's working orders, and stops it. Open positions stay as
they are. Nothing is redeployed. Its keys then serve no strategy and can name another.

**Before deploying this release (#77): every earlier-version strategy flat, no order working.**
This release stops every strategy registered in an earlier format, and the signer forgets its
item key: nothing can then cancel or close for it through the platform. So before you approve
the **Release** run, for each strategy that will be listed on **旧版** (every agent strategy
enabled with a manifest that named a subaccount, key slots and limits, and every version 1
strategy):

1. On the current console, open its run page: **持仓** must read **无持仓**, and no order under
   **最近订单** (or on its **订单和回执** page) may still be working (sent, accepted or working,
   with no filled, canceled, expired or rejected receipt after it). If it holds a position,
   press **立刻平仓** and approve each close; if an order is working, wait for it or take the
   strategy off (**下线**), which cancels it.
2. On OKX, sign in to the strategy's subaccount and check **交易 → 期权**: **当前委托** (open
   orders) is empty and **持仓** (positions) shows nothing for the instruments the strategy
   traded. The venue is the truth; the console only shows what was reported.
3. Take it off (**下线**) once both are empty, then deploy.

A strategy still holding a position after the deploy keeps it at OKX, untouched by the
platform: close it on OKX by hand, or enable a strategy in the current format on the same keys
(the option seller takes its kind of positions over when it starts).

**Strategies of earlier versions.** Strategies registered before this version (the version 1
console's, and agent strategies enabled with a manifest that named a subaccount, key slots
and limits) are listed on the **旧版** tab of **策略**, marked **已停用（旧版）**: they no longer
run, by any path. Their agent submits a manifest in the current format under the same id, and
you enable it again with its two keys.

**Switching the option seller to the template.** The seller started from its template takes
over the position the old app holds: on every start it reads the BTC-USD short options its
subaccount holds from the venue and records them as its own (on the first, with empty
storage, that is the old app's position), then holds
them to expiry or closes them by its normal rule. Each of its closes is an ordinary order that
waits for your approval, and the signer refuses a close larger than the position the venue
holds.

1. Wait until between cycles: after the day's expiry (08:00 UTC) and before the next check
   time, so no open or close of the old strategy is under way.
2. Take the old app off: stop `sunshine-live` (`flyctl scale count 0 -a sunshine-live`), so
   it places nothing more. Cancel any order of it still working on OKX; its positions stay.
3. On the **密钥** page add the subaccount's live trade and read-only keys, made as above.
4. On the **策略** page, **新建策略** from the template with its id; **提交审核**, read the review
   page, press **启用**, choose **实盘** and the two keys, and **用通行密钥启用实盘**. The signer
   holds the registration, then applies it.
5. The strategy starts, takes the subaccount's options as its own (its warden says which in
   the chat), and its first open goes out at its next check time.

### Reading the console

The pages carry data and state only, no instructions; this section is where the instructions
are. The console's text is Chinese; labels are quoted here as the pages show them.

- **Navigation.** On a wide screen a sidebar on the left lists **审批** (approvals, with the
  number waiting: orders plus strategy versions), **策略** (strategies), **密钥** (keys),
  **Agents** and **通行密钥** (passkey). Under them are two lines: **签名机** (the signer's last
  published state, shown once it has published one) and **引擎** (正常, 只减仓 or 已停止交易
  for all strategies, or how many strategies are tightened), and **登出** (sign out). Both
  lines are the last state the signer and the engine wrote to the database, not a live
  check that they are up. On a phone the same
  pages are icons in a bar at the bottom, with 登出 last; the two lines are not shown there.
- **Lists.** Every list is rows with a quiet column header; a state is a small badge. A row's
  primary action is a button on the row (**审核** on 审批); the others are in its **⋯** menu,
  which opens by click, tap or keyboard (Enter or Space, then the arrow keys). On **策略** a row
  opens a panel on the right with the strategy's details and the same actions. A page's one
  primary action is the button top right (**新建策略**, **新建 Agent**).
- **Dialogs.** Creating something, adding a key and every step that needs your passkey open a
  dialog (rising from the bottom on a phone). A dialog that takes something off or revokes
  first says what it will do and asks you to confirm; Escape or 关闭 closes it without
  sending anything.
- **审批** lists what waits for you: **订单** (an order an agent or strategy asks
  you to approve) and **策略** (a version an agent asked you to review), with the agent, the
  mode and the short code. **审核** opens the review page.
- **Rejecting.** A review page has **拒绝** (reject) beside the passkey button. It asks again,
  with an optional reason (原因) the agent can read, and needs no passkey: a rejection only
  takes something away. The order or version leaves **审批** and its count, and its page
  shows **已拒绝** with when and why, and no button. A rejection cannot be undone. See
  "Rejecting an order or a version" below for what it does and does not stop.
- **策略** has three tabs, kept in the address so a reload or a shared link keeps them:
  **运行中** (running), **已保存** (saved) and, when there are any, **旧版** (version 1
  strategies). When a strategy or the signer has been tightened, **交易状态** (trading state)
  is at the top of the page as a stack of cards, halted ones first, with the number tightened
  beside it: each card has the name, the state (**已停止交易** in red, **只减仓** in amber) and
  the reason. Pointing at it, focusing it or tapping it fans the cards out over the list; a
  second click, Enter or tap (**查看并恢复**) opens a dialog that lists every tightened state
  with **恢复交易** or **恢复签名机**, which asks again and then for your passkey.
- **密钥** is the key library: one group per subaccount (its name, else its UID), each key a
  row with its name,
  **交易** or **只读**, where it is held (签名机 or 引擎), its environment, its state and
  fingerprint, the strategy it serves, and a refusal reason if its holder refused it.
- **Agents** lists the identities with their id, scopes, expiry, last use and state;
  **换发令牌** and **吊销** are in the row's **⋯** menu, each behind a confirmation.
- **Review pages** (an order, a manifest) and **通行密钥** are full pages: a path at the top
  (**审批 › 订单**) leads back, the title and state badge follow, and the passkey button, where
  the page offers one, comes after everything it signs.
- **The short code.** Whenever you sign something (an order approval, a registration, a
  library key), the page shows its short code in large type, with "已发送" beside it once it has
  gone. The signer's Telegram message shows the same code. Compare the two during the hold
  (`approval_hold_seconds`, 10 seconds by default); if they differ, press **撤销** in Telegram
  before the hold ends. On an order's approval page the code is there before you sign:
  compare the line (`#<nonce> <code>`, and `原单 <code>` for a reprice or cancel)
  with the signer's message and approve only if they are the same. A read-only key goes to
  the supervisor, which checks it and reports the result on **密钥**; there is no hold to
  watch.
- **A red line** is a reason the page offers no passkey button, one line per reason. "不可签署"
  beside a manifest's code means such reasons are listed at the end of that page. Do not
  work around one.
- **Waiting.** A tab switches at once; until its data arrives the page shows its outline
  and a loading mark. A button that calls the server shows what it is waiting for (正在连接,
  等待通行密钥, 正在提交) and takes no second click. A passkey prompt appears only once the
  server has answered, so a sleeping console is woken before you are asked. When the server
  fails or does not answer (20 seconds for a page, 60 for sending), the page says so and
  offers **重试** (retry).
- **Fresh data.** Coming back to the console's tab after a few seconds away reads the page's
  data again. A session that has ended takes you to the sign-in page at your next page or
  action.
- **Light and dark** follow your system setting.

### Strategies an agent proposes

An agent proposes a strategy through the console as a manifest
(`contracts/schemas/manifest.schema.json`), with a code bundle when it is hosted; the
settings a hosted strategy reads are a file of its bundle (`settings.json`). The console
stores each by the hash of its content in the main database (`manifests`, `code_bundles`),
and nobody can change or remove a stored row, not even the database owner. The console
records which agent submitted each and shows an agent only its own. An agent may also ask
for its manifest to be enabled; that only puts it on the console's list (`enable_requests`)
and changes nothing else. One agent may have at most `AGENT_MAX_STRATEGIES` strategies (20)
and store at most `AGENT_MAX_STORED` versions (500); raise them on the console if an agent
needs more.

Nothing an agent submits runs. The supervisor starts an agent strategy only after it has
verified your passkey over a registration that carries the manifest, has found that exact
manifest stored and, for hosted code, the code bundle at the hash the manifest names. A new
version of a manifest is a new hash; the approved one keeps running until you enable the new
one.

### Approving an agent's strategy

1. **审批** lists, as rows marked **策略**, each version an agent asked
   you to look at: the agent's name, the strategy, hosted (托管) or remote (远程), and the
   manifest's short code. "已过期" means a newer version was asked for since; it cannot be
   signed.
2. Open one. The page shows who submitted it, the mode (hosted: its code runs on this
   service; remote: it runs on the agent's machine and sends order requests), its title and
   description, and for a hosted strategy every file of the code with a line-by-line
   difference from the approved code ("首个版本" when nothing was approved before). Read all
   of it: this is the review of that exact version.
3. Your browser recomputes the manifest's hash and the code bundle's from what it shows. If
   one does not match, the page says which and offers no button.
4. Press **启用** and choose the environment and the two keys (section 6, "Enabling"). Your
   passkey signs this manifest with them, and the signer and the supervisor check it again.
   The signer's Telegram sentence then shows the strategy, `策略描述 <code>` and, for hosted,
   `代码 <code>`. Compare them with the codes at the top of the page (the large one is the
   registration's, shown as "已发送") during the 10-second hold; if one differs, press 撤销 in
   Telegram.
5. **策略** lists the strategies the service runs under **运行中** (approved and switched on,
   with its state: 持有期内 during the signer's hold, 已上线, or 新版本待审批 while a newer
   version waits) and the others under **已保存** (草稿, 未上线, 已拒绝, or 待审批 for a
   strategy approved before whose next version waits). A version waiting for approval is
   shown and opened on **审批** only: a strategy whose first version waits is on neither list,
   and no list links a version other than the approved one. **用通行密钥下线** on **策略**
   signs a disable that names the live manifest's hash.

Built-in strategies keep their own form on **策略**.

Every order an agent strategy sends waits for your passkey approval on **审批**, then the
hold. Its limits are the risk gate's, on its **参数** tab (section 6); the gate applies them
before the order reaches you, and the signer refuses a close larger than the venue's
position.

### Rejecting an order or a version

Press **拒绝** on the review page, give a reason if you want the agent to know it, and
confirm. The rejection is stored by the console in its own schema (`web.rejection`, one row
per order or version, append-only for every role) under your signed-in account. It is the
console's word only: no machine that holds a key reads it, so it can only take something
away.

- **An order.** The console never offers it for approval again and refuses an approval for
  it, also from a page opened before you rejected it. The signing machine does not learn of
  the rejection: the order keeps waiting there, its Telegram message stays, and it expires at
  its `expires_at` (15 minutes after it was made, by default) with an `expired` receipt; until
  then a strategy that has one live order at a time sends no other. The agent reads the
  order as `rejected_by_human`, with your reason in `detail`, also after it expired. An
  order you already approved cannot be rejected: undo it in Telegram during its hold.
- **A strategy version.** It leaves the list for good: the console refuses to put it live,
  and the agent cannot ask for it again; it must submit a new version. The strategy's state
  is what it would be had nobody asked (草稿 for a first version, 已上线 with the approved
  version still running, or 未上线), and the agent reads the rejection, with your reason, on
  that version in `get_strategy`. A version whose passkey approval is already with the
  signing machine cannot be rejected; one the signing machine refused, or you undid in its
  hold, can.
- **Rejecting is refused** for something no longer waiting, or already rejected.

### Connecting an agent (MCP)

An outside agent works through the console's MCP endpoint, `https://<console>/api/mcp`
(Streamable HTTP; MCP revision 2026-07-28, and the 2025 revisions for older clients).

1. Open **Agents** in the console and press **新建 Agent**. In the dialog give the agent a name, a token lifetime in days (1 to
   365) and its scopes: **读取** (read: its own strategies, versions and order outcomes),
   **提交** (propose: submit code and manifests, ask for enabling), **下单** (trade: send order
   requests for an approved remote strategy). Tick only what it needs; 下单 is off until you
   tick it.
2. The dialog shows the token once ("仅显示一次") with a copy button, and under it the address the agent sends
   it to as a bearer token. Hand it to the agent's operator over a channel you trust;
   the console keeps only its hash and cannot show it again.
3. The agent's MCP client connects to the address above and sends the token on every request
   as `Authorization: Bearer <token>`. There is no OAuth sign-in to go through.
4. **换发令牌** (new token) replaces an identity's token with a fresh one of the same scopes and
   lifetime; the old one stops working at once and the agent keeps its strategies, because
   the engine knows it by the identity (`agt_...`), not by the token. It works after the
   token has expired too. **吊销** (revoke) ends the identity for good: its tokens are refused from the next
   request, its name is not given out again, and its strategies stay as they are (take a
   live one off on the **策略** page).

What an agent can do with it: list and read its own strategies, manifest versions and code;
submit a code bundle; submit a manifest; ask you to enable a version; send an order
request for an approved remote strategy and get its outcome in the answer; read an order by
its request id, and see what you rejected, with your reason. There is no tool that approves,
rejects, enables, disables, enters a key or changes a limit, and a token is not a console
sign-in. Everything an agent sends still waits for
your passkey.

The console refuses an agent beyond `MCP_REQUESTS_PER_MINUTE` requests a minute, and beyond
`MCP_ORDER_REQUESTS_PER_MINUTE` order requests a minute, and says so in the refusal. Both
are counted in the console's memory, so a restart empties the current minute.

Every request of an authenticated agent is one row of `web.mcp_audit`: when, which identity
and token, the method and tool, how it ended, and a summary of the arguments (ids and hashes
as they are; code and any other content only as a SHA-256 and a size). The table
is append-only: a trigger refuses UPDATE, DELETE and TRUNCATE for every role. Read it with
SQL for now, for example
`SELECT at, agent, tool, status, detail FROM web.mcp_audit ORDER BY pos DESC LIMIT 50;`.
Requests without a valid token are refused and not logged, and of the refusals for
exceeding the request limit only the first in a minute is.

### One order, one record: the main database is off every strategy's order path

An order is one thing: the item in the item store, and its states are the signing
machine's receipts (epic #40, decision D11). An agent strategy's order request is not
stored anywhere. It is the order's first state: the item made for it carries the request's
`request_id`, the item store refuses a second item with the same strategy and
`request_id`, and the signing machine refuses one from its own records as well
(`docs/signer.md`).

So a request is never placed twice, whatever restarts in between, and nothing in the
engine has to remember it:

- Before it acts, the strategy's trusted process (a hosted strategy's warden, a remote
  strategy's host) looks the item up by strategy and `request_id`. If there is one, signed
  by the strategy's own item key, the answer is that order. If there is none, the risk gate
  judges the request now and the item is written.
- If the item store cannot be read or written, nothing is placed and the caller is told to
  send the same request again. A write whose reply was lost is found by that retry.
- What the gate refuses is answered to the caller and recorded as a risk event; it is not
  an order and leaves nothing else behind. The same `request_id` sent again is judged
  again.
- A reprice, a close and a cancel are requests of their own, each with its own
  `request_id`. A reprice's or a cancel's `parent` names the `request_id` of the open or
  close it changes; the process finds that order the same way. A close names no open: the
  strategy decides what it closes, and the signer refuses one larger than the venue's
  position.
- Once a `request_id` is an order it stays that order, also when the signing machine
  rejects it or you undo its approval. A new order needs a new `request_id`.

The main database is beside the order path for every strategy, agent strategies included:
the gate reads a copy of its risk state kept in memory, writes go to it in the background,
and a failure there is reported and stops no order. A halt written there by the supervisor
or an operator still reaches a running warden or remote host within a couple of seconds; a
resume (signed with a passkey on the strategies page, `docs/operations.md`) restarts the
strategy's processes, so it takes effect when they next start. The item
store is the one database on the path.

**Remote strategies.** The console checks that the agent owns the strategy, that you
approved and enabled it as a remote strategy, then writes the request to the item store (`order_requests`) as the order's first state,
"requested", dated by the database's clock. The strategy's host is woken by a notification
(and polls every second besides), puts the request through its risk gate and either signs
it as an item or marks it refused with the gate's reason. A request no host took up within
15 seconds (`order_request_ttl()`) is never placed: the database refuses an item for it, and
the host marks it expired. The console waits up to five seconds for the outcome and
otherwise answers "requested"; the agent reads the rest by `request_id`. The same request id
with the same body returns the same order or the same refusal; with another body it is
refused. One agent may have `AGENT_MAX_IN_FLIGHT_ORDERS` (4) requests waiting for a host at
once.

An agent reads its orders, hosted or remote, from the item store: the item and the signing
machine's receipts after it, or the request with its outcome. The console shows receipts
as stored and does not verify their chain; the signing machine and the engine do. Orders of
a hosted strategy come only from its code.

**A remote strategy's host has no network of its own.** It runs in a network namespace with
only a loopback, like hosted code, and reaches what it needs through Unix sockets the
supervisor lays out in `REMOTE_NET_BASE` (`/run/sunshine/remote-net/<strategy>`), a
directory only the unprivileged uid may enter:

- the venue's REST host (`www.okx.com`) through the same default-deny egress proxy as hosted
  code (`<strategy>/egress`), for the gate's own reads with the read key;
- the item store, and the main database when `DATABASE_URL` is set, through fixed routes
  (`<strategy>/tunnel`, `arb.hosted.tunnel`). Each route leads to the one host and port of the
  supervisor's own URL, never to anything a manifest or the host chooses. The host keeps the
  database's name for TLS and only dials it at the route's loopback port.

At start the supervisor logs `remote hosts: network confined`, or `remote hosts refused:
<why>` where it cannot make a network namespace (it needs `CAP_SYS_ADMIN` and
`CAP_NET_ADMIN`); then no remote strategy's host starts. `python -m arb.hosted.selftest`
checks that such a host reaches its database through its route and cannot reach that
database, or any other address, directly.

Migration `0010_drop_order_requests.sql` removes `order_requests` and `order_events`; **Release**
(section 2) applies it before it deploys.

### Hosted code and how it is confined

The supervisor runs as root for one reason: to start children. Every child drops to an
unprivileged uid with `no_new_privs`: built-in strategies and a hosted strategy's warden to
10001 (`SUPERVISOR_CHILD_UID`), hosted code to a uid of its own (20001–20999). A hosted
strategy is three processes:

- **egress** (uid 10001): a CONNECT proxy on a Unix socket in the strategy's directory. It
  lets out only OKX's REST and WebSocket hosts (demo's included), by name, on port 443, to
  public addresses.
- **warden** (uid 10001): holds the risk gate, the `OrderRouter`, the item key and the
  strategy's read-only key. It takes order requests from the code over a second socket and
  checks each against the gate.
- **hosted code** (its own uid): a NautilusTrader node (`sunshine.runner`) that loads the
  approved strategy class by import path. No database connection and no key but its read
  key. New network, mount, IPC and UTS namespaces, so the only way out is the two sockets;
  `/proc` shows it only its own processes; `/tmp`, `/run`, `/home`, `/root`, the other
  strategies' directories and every path in `HOSTED_HIDE` are empty to it; its code is
  read-only under `/sandbox/code`. None of the service's own code is there: the directory
  the engine's code is installed from (`/app/src`) holds only the platform interface
  `sunshine`, read-only, and the release's config and contracts are empty, so `import arb`
  fails. Where that cannot be done (the service's code installed beside its libraries),
  hosted mode refuses. A control group of its own bounds the strategy as a
  whole, every process it starts counted together: memory (`HOSTED_MEMORY_BYTES`, 1 GiB;
  over it the kernel kills a process of the strategy), processes and threads
  (`HOSTED_PROCESSES`, 32) and a CPU rate (`HOSTED_CPU_SHARE`, half a CPU; over it the
  strategy is slowed, never killed). Per process: open files (`HOSTED_OPEN_FILES`), file
  size (`HOSTED_FILE_BYTES`) and reserved addresses (`HOSTED_ADDRESS_SPACE_BYTES`, 4 GiB).

Each warden serves Prometheus metrics on a port of its own: the supervisor gives the
strategies `METRICS_PORT` (9091) and the ports after it, one each while it runs, and the first
is the one Fly scrapes. The server listens on every address of the engine machine, so it is
reachable from your organisation's private network, not from the internet (no service in
`apps/engine/fly.v2.toml` exposes it), and not from the hosted code, whose network namespace has only its own
loopback. What it publishes is the strategy's equity, open contracts and delta, the venue's
margin ratio, the index price and its 30-day average, the signal side, when the last decision
ran, the age of the oldest feed, the trading state, and counts of orders sent and of orders
the gate refused by rule. No key material, and no order's contents: no price, size, id or
request id.

The node's only execution client (`sunshine.exec_client`) turns the strategy's order
commands into order requests on the warden's socket; the process holds no trading client
and no trade key. Its market data comes from the framework's OKX data client through the
egress proxy. That client takes a proxy only as a TCP address, so the network namespace
has its own loopback, up, and the runner relays `127.0.0.1` to `egress.sock`
(`sunshine.relay`). The loopback reaches nothing but the strategy's own processes, and
the relay decides nothing: the proxy outside still refuses every host but OKX's
(`www.okx.com`, `ws.okx.com`, `wspap.okx.com`).

Measured on 2026-12-09 (4 CPUs, 841 instruments loaded from OKX's public API, two streams
open): a node uses about 150 MB of memory (65 to 75 MB charged to its control group), 7 or
8 threads, and needs no writable directory. It reserves about 1.8 GiB of addresses, which
is why that per-process limit is separate from the memory limit and larger.

The namespaces and control groups need `CAP_SYS_ADMIN` in the supervisor, and bringing up
the loopback inside a strategy's network namespace needs `CAP_NET_ADMIN` (a Fly machine has
both; Docker needs `--cap-add SYS_ADMIN --cap-add NET_ADMIN`). On a host that runs AppArmor
(Ubuntu, GitHub's runners), Docker's `docker-default` profile denies those mounts even with
`CAP_SYS_ADMIN`, and hosted mode refuses: run the supervisor with
`--security-opt apparmor=unconfined`, or a profile that allows its mounts. The rehearsal does
this only where AppArmor is on, and its self-test checks the confinement either way. At start
the supervisor:

1. mounts the control group hierarchies (version 1 or 2) where only it sees them and
   creates the strategies' groups below its own;
2. tries the whole confinement on a test child, which must find the platform interface and
   none of the service's other code;
3. has a confined child list every file hosted code could read, and looks in each for the
   value of every secret it was started with (variables named `…KEY`, `…SECRET`, `…TOKEN`,
   `…PASSWORD`, `…SEED`, `…_URL` and the password in a URL), so a file the platform adds
   cannot hand hosted code a secret.

It logs `hosted mode: available` or `hosted mode refused: <why>` (for a secret found, the
path and the variable's name, never its value); when refused, hosted strategies do not start
and built-in and remote ones are unaffected. To check a machine by hand:

    python -m arb.hosted.selftest

It starts hostile strategies, each a NautilusTrader strategy in the runner's node, under
the real confinement and prints `PASS` or `FAIL` for each thing they try (read a secret, see
or signal another process, import the service's code, leave by any way but the proxy, write their code, exhaust
memory, CPU or processes, find a secret in a file) and for the one thing they may do: hand
an order to their warden. The venue's public API and the warden are stood in for
(`arb.hosted.fake_okx`; a warden that records the request and places nothing), so the test
needs no network and no key.

**What is not confined, for you to accept:** no system call filter (seccomp) is applied, so
hosted code may make any system call its uid and namespaces allow; the kernel is the
boundary, and a kernel flaw reachable from an unprivileged process would reach past it.
Hosted code can also read the image's other world-readable files (the Python runtime and its
libraries); the start-up scan checks that none holds a secret.

### Writing a hosted strategy

Hosted code is an ordinary NautilusTrader strategy for the pinned version (`2.0.0rc9`): a
`Strategy` subclass and its `StrategyConfig`, in a bundle of Python files. The runner adds
it to its node with `ImportableStrategyConfig`, as the built-in strategies are loaded.

- **`code.entry`** names the strategy class as `module:Class`. Its config class is found by
  convention: the same name with `Config` appended, in the same module (`strategy:Seller`
  is configured by `strategy:SellerConfig`).
- **Settings** are the bundle's `settings.json`, an object handed to the config class as
  keyword arguments. JSON values only.
- **What it may use:** everything a strategy has in a live node. Instruments of the risk
  file's families are in the cache at start, with the venue's own multiplier, minimum size
  and tick; `subscribe_quotes` and the other data subscriptions; the clock and timers; the
  cache; the portfolio. The account it sees is the one its warden reads (equity in the
  settlement currency), refreshed every half minute. For other HTTPS the process has
  `HTTPS_PROXY` set, which `urllib`, `httpx` and `websockets` follow.
- **Orders** are the framework's own calls. Each becomes an order request to the warden,
  where the risk gate and the `OrderRouter` decide:

  | Call | Becomes | Comes back as |
  |---|---|---|
  | `submit_order` of a limit SELL | sell to open | `OrderSubmitted`, then `OrderRejected` (with the reason) or `OrderAccepted`; later `OrderFilled`, `OrderCanceled` or `OrderExpired` |
  | `submit_order` of a limit BUY | buy to close | the same |
  | `modify_order(price=...)` | a new price for a working order | `OrderUpdated` or `OrderModifyRejected` |
  | `cancel_order` | cancel of a working order | `OrderCanceled` once the venue confirms, or `OrderCancelRejected` |

  `OrderAccepted` means the warden took the order and handed it to the signing machine,
  which may still wait for a human's approval; an order the signing machine or the venue
  then turns down ends as `OrderCanceled`. A buy names no sell: the strategy keeps its own
  book of what it holds (below), and the signer refuses a close larger than the position the
  venue holds. The request id is the order's client order
  id (for a modify or cancel, the command's id). It goes into the signed item, and a
  request id that already has an item is answered with that order and never placed twice.
  An order the gate refused left nothing behind, so the same order submitted again is
  judged again. Under `DRY_RUN` an order that passes the gate is reported as rejected with
  `dry run: ...` and no item is written.
- **What it cannot do:**
  - import anything but the Python standard library, the image's libraries (NautilusTrader
    and the engine's other pinned dependencies), the platform interface `sunshine` and its
    own bundle; nothing else of the service is on disk where it runs (`import arb` fails),
    and nothing is installed for it. Logic it shares with a built-in strategy is a copy in
    its bundle, so the version you approved is all the code that runs;
  - reach any host but OKX's, on port 443;
  - place anything but sell-to-open and buy-to-close limit orders: market orders, order
    lists and a change of quantity are rejected;
  - write files (its directory is read-only and nothing else is writable), or read any
    key but its read-only one;
  - use a request id starting `warden-`: those are the warden's own orders.
- **Settings the config class does not read.** Given settings its config class refuses,
  the framework makes the config without arguments and sets each setting on it as an
  attribute, without a word. A class that must refuse an unknown setting checks
  `vars(config)` in the strategy's `__init__` too, as the option seller's template does.
  Cancel and modify take the order's `ClientOrderId` (`cancel_order(order.client_order_id)`),
  not the order.
- **After a restart** the node reconciles with its warden before the strategy starts: the
  orders still working, from the item store and the signer's receipts, under the client
  order ids they were sent with and with what they have filled; and the positions, from the
  venue, with the venue's average open price (a position the venue gives no open price
  for is left out, and logged). A strategy receives the events of those orders only once
  it claims them, with the framework's `external_order_instrument_ids`. That field is set
  when the config object is made, so a config class sets it in `__new__`, as the example
  below does.
- **The risk layer is the warden's**, the same for every strategy and run from the warden's
  own reads of the venue and the receipts, never from what the code says: the continuous
  monitor (every `sample_interval_secs` of the risk file) and the trading state, which only
  tightens, with the limits of the strategy's parameter page. When the monitor calls
  for a forced close, the warden cancels the strategy's working orders and buys each short
  back itself, through the same gate and `OrderRouter`: one order at a time, each waiting
  for your approval like any other, at the ask but never above mark plus the risk file's
  `max_buy_premium_to_mark`. A close
  waiting for its approval is never repriced, so a human approving it never has it voided
  under them; once the signing machine has sent it, it follows the ask at most every 30
  seconds, each reprice asking only for what is left of it. While it runs, the warden
  refuses every order of the code's but a cancel. What it cannot fix alone (a refusal) it
  says once and then every 15 minutes while it lasts. A halt written to the main database (by the operator's bot, the supervisor
  or a human) pulls the strategy's working orders too.
- **Beside its orders**, the warden offers the code these, through the platform interface
  (`import sunshine`; the warden's side is `arb.hosted.facilities`):
  - `recall(key)` and `remember(key, value)`: the strategy's own storage across restarts,
    where it records the orders it placed and the positions it holds; this strategy's rows
    only, in the main database (`strategy_state`). NautilusTrader's `on_save` / `on_load`
    need a cache database the confined process cannot reach (`docs/findings.md`). Keys are 1 to 64 of
    `A-Z a-z 0-9 . _ -`, values text of at most 4096 characters, at most 64 keys;
    `remember(key, None)` forgets one. The main database is off the order path: when it
    does not answer, both raise `MemoryUnavailable`, and a strategy that relies on its
    memory must then not open.
  - `notify(text)`: a message to the operators' chat, at most 1000 characters and 20 an
    hour, shown under `📝 策略代码的消息 · <strategy>` so it never looks like one of the
    platform's alerts. False when refused.
  - `account()`: the subaccount's equity and positions as the warden read them from the
    venue just now. When that read failed it raises `VenueUnread`, so an empty list of
    positions always means flat.
  - `items()`: its latest orders with the signing machine's receipts, by item id (which
    of them reached the venue, or ended before it did).
- **Its lifecycle** is the framework's: `on_start` when its node starts; `on_stop` when the
  strategy is halted (HALTED in its trading state) or taken off; `on_resume` after your
  passkey-signed resume. A pause stops only its opens, at the warden.
- **The built-in option seller is a hosted template** (`contracts/templates/sma_strike.json`),
  started from the console's **从模板新建**. Its bundle is all its code, about 1,700 lines
  you read on the review page: `strategy.py` (the NautilusTrader strategy, `code.entry`
  `strategy:SmaStrike`), `rule.py` (signal, expiry and strike choice, sizing), `cycle.py`
  (the daily cycle), `chaser.py` (the chaser's prices) and `market.py` (its reads of OKX's
  public endpoints), and its settings in `settings.json` (venue, family, index, check time,
  average window, expiry days, leverage, spread, the chaser's steps). It decides as the
  built-in strategy does (`arb.core`, which it copies and does not import). Its source is
  kept in `apps/engine/templates/sma_strike/`, where it is linted, type-checked and tested;
  `apps/engine/scripts/make_templates.py` writes it into the template.
  It reads the index's daily closes and the option chain from OKX's public REST endpoints
  through its egress proxy; its equity is the one its warden reports. It keeps its book (the
  options it holds) and the day it has decided with `remember` (`book`, `decision`), and
  decides from its own book; when that memory cannot be read it does not decide. On every
  start, on every resume after a halt, before each daily decision and every 30 seconds while
  it waits for a position to go, it sets its book to the BTC-USD short options the venue holds
  in its subaccount (`account()`; it only sells to open, so a long is not its own), says in
  the chat when that differs from the book it kept, and decides nothing until such a read
  succeeds: that is how it takes over a position opened before it ran, and how fills it did
  not see (while it was down, or of the warden's forced close after 立刻平仓 or REDUCING) reach
  its book. A fill seen before the first read waits 10 seconds, so the read includes it. When
  it cannot tell what it owns (the read failed, a short of its kind is not loaded, or more
  than one short is held) it says why in the chat once, then every 15 minutes while it
  lasts. Its decisions and its
  own alerts reach the chat through `notify`. After a restart it cancels every order still
  working in its node (an open may still wait for its approval) and decides only once the
  warden has confirmed each. It reads the endpoints of the environment its enable chose
  (demo or live), which the supervisor passes on to the strategy.
  Its chaser steps, and spends its patience (`open_timeout_secs`), only while its order is
  at the venue, as the signer's receipts tell it; a new price is a reprice of the same open
  (`modify_order`), which waits for your approval like any item, so while every order needs
  approval the seller chases at the pace you approve. An open you undo, or leave to expire
  unapproved, ends its day: it says so once and sends no other open that day.
- **What the operator does to it** acts at the warden and needs nothing from the code: a
  pause refuses its opens (closes and cancels still go through), and **立刻平仓** pauses its
  opens and starts the warden's forced close, as above: each close waits for your approval. Each fill the signer's receipts show is recorded and
  announced by the warden, under the strategy's name, as are its alerts. The warden
  publishes the account it reads (`strategy_accounts`) for the operator's bot.

A minimal bundle, `strategy.py`, with `code.entry` `strategy:Seller` and a `settings.json` of
`{"instrument": "BTC-USD-270326-60000-P.OKX", "contracts": "1"}`:

```python
from decimal import Decimal

from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import InstrumentId, OrderSide, TimeInForce
from nautilus_trader.trading import Strategy


class SellerConfig(StrategyConfig):
    # Claims the orders on its instrument that the node finds after a restart.
    def __new__(cls, *, instrument, **_other):
        ids = [InstrumentId.from_str(instrument)]
        return super().__new__(cls, external_order_instrument_ids=ids)

    def __init__(self, *, instrument, contracts, **_other):
        super().__init__()
        self.instrument = instrument
        self.contracts = contracts


class Seller(Strategy):
    """Sells the configured contracts once, at the first ask it sees."""

    def __init__(self, config):
        super().__init__(config)
        self._instrument_id = InstrumentId.from_str(config.instrument)
        self._contracts = Decimal(config.contracts)
        self._sent = False

    def on_start(self):
        self.subscribe_quotes(self._instrument_id)

    def on_quote(self, quote):
        if self._sent:
            return
        self._sent = True
        instrument = self.cache.instrument(self._instrument_id)
        order = self.order_factory.limit(
            self._instrument_id,
            OrderSide.SELL,
            instrument.make_qty(self._contracts),
            quote.ask_price,
            time_in_force=TimeInForce.GTC,
        )
        self.submit_order(order)

    def on_order_rejected(self, event):
        self.log.warning(f"not placed: {event.reason}")

    def on_order_filled(self, event):
        self.log.info(f"sold {event.last_qty} at {event.last_px}")
```

Test a strategy outside the service first, on a machine that holds no key (a NautilusTrader
backtest or sandbox node); what runs here is only the version a human approved.

## 7. First demo order

Enable trading on the engine as before (`TRADING_ENABLED`, `DRY_RUN=false`). The first
order appears on the console's Approvals page; check it and approve it with your passkey,
then check that the console, the signer's receipts and OKX agree. The signer's OKX client
has only met a fake venue so far; this is its first contact with OKX.

## Assumptions to confirm

- A rejection on the console is the console's word only, under your signed-in session, with
  no passkey. The signing machine does not read it, so a rejected order waits there until it
  expires. Making the signing machine decline it at once would mean it acts on a row it
  cannot verify by signature; that is not done.

- A request id that became an order stays that order for good. After the signing machine
  rejects an item, or you undo its approval, the agent or the hosted code needs a new
  request id for a new attempt.
- An order request is decided once. A request the gate refused, or one no host took up in
  time (its host taken off or restarting), keeps that answer; a new attempt needs a new
  request id.
- Every remote strategy's host runs under the same unprivileged uid on the engine machine
  and reads requests from the item store as `item_engine`, each for its own strategy only;
  a host refuses a request for another strategy. Whatever reaches a host still
  passes that strategy's gate, the signing machine and your approval.
- A warden or remote host loads the risk state (trading state, today's order counts) from
  the main database when it starts and then keeps its own copy, as a built-in strategy
  does. If the main database is down at start, the process does not start.
- A hosted node has met OKX's public API only: its instruments and quote streams, through
  the real egress proxy, with no key. With a read key the framework's data client sends the
  same public requests (it did not log in when given one against the stand-in venue); the
  first approved hosted strategy is its first run with a real read key, and the demo
  environment's hosts (`wspap.okx.com`) were not exercised at all.
- A hosted node's thread count follows the machine's CPU count (7 or 8 on 4 CPUs). On a
  much larger machine, raise `HOSTED_PROCESSES` if a node fails to start its threads.

- A signed-in human makes and revokes agent identities without a passkey: an identity only
  lets an agent propose and ask, and each effect still needs one.
- An agent's token is a long-lived bearer token (up to 365 days) rather than an OAuth
  grant. Whoever holds it is the agent until it expires or you revoke it.
- OKX's `GET /api/v5/account/config` returns `perm` and `ip` for the requesting key
  (docs/findings.md); the signer and the strategy processes rely on it.
- A subaccount's key can trade options (the design lists this as unverified).
- A strategy put live from the console is an instance of a class the live node can already
  host (today only the option seller), using settings and risk files in the release. A new
  strategy class is new code and still arrives in a reviewed release.
- Taking a strategy off leaves its positions open (short options run to expiry); the
  design's "close first" choice is not built yet.
- A registration acts only within its 15-minute window. If the signer or the supervisor is
  down for that whole window, it never acts on it, and you approve again.
- The signer keeps registrations in its own database. If that database is lost, it forgets
  them and refuses every strategy's items until you put each live again; it also turns
  tighten-only, as it does whenever it finds receipts but no state of its own.
- Receipts carry no fee; a fill recorded from a receipt is stored without one (empty, not
  zero) and announced as "回执不含，见账户". The account's equity, read from the venue,
  includes fees.
