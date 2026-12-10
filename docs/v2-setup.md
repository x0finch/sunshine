# v2 setup: the steps only a human can take

Everything here handles a key, a password or an approval, so an agent does not do it.
Work through it in order. The whole path can be rehearsed locally first, with throwaway
keys and a fake OKX: see `ops/rehearsal/run.sh`. It plays every part from the deploy
images: the human in a browser with a virtual passkey starts the option seller from its
template, approves its manifest, enters its keys, and approves its order through the hold
to the fill; the seller, confined, decides its day from the stand-in venue's index and
option chain and places its open through its warden. Then an outside agent, working only
through the console's MCP endpoint with a token the human issues, proposes a hosted
strategy (the example below) and a remote one; the human approves both and enters their
keys; each sends one open, the human approves both and they fill. Last the human takes the
seller off. Then come the
refusals: a request id reused for another order, a close outside the manifest's price band
(passed by the gate, rejected by the signer), an order on an instrument id with the
framework's venue suffix (the stand-in venues, like OKX, refuse any id they do not list), a
code version never approved (it never runs), and the revoked token. The hosted node meets a stand-in venue behind its egress proxy
(`HOSTED_STAND_IN_VENUE=1`) and the gates read the fake OKX (`OKX_REST_BASE_URL`). Each of these is
allowed only with `ARB_ENV=rehearsal`, a value nothing but the rehearsal uses: with any
other value, or none, the supervisor refuses to start and the egress proxy refuses to serve
a stand-in. The supervisor logs the ones in use at start (`rehearsal stand-ins: …`).

## What runs where

| App | Built from | Holds | Reaches |
|---|---|---|---|
| `sunshine-engine` | `apps/engine/Dockerfile.v2` | supervisor: master key, intake key, read-only keys (memory only) | databases; OKX through its children |
| `sunshine-signer` | `apps/signer/Dockerfile` | trade keys (encrypted, in its own database), master key, intake key, receipt key | item store, its own database, OKX |
| `sunshine-console` (Cloudflare Worker) | `apps/web` (`wrangler.jsonc`) | login sessions; only ciphertext of keys | main database (as `arb_console`), item store (as `item_console`), each through Hyperdrive |

The engine and the signer run on Fly. The console is a Cloudflare Worker on the free plan:
its pages are static files Cloudflare serves without running the Worker, and the Worker runs
only the console's API, server functions and MCP endpoint (section 3).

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

A human creates the three databases. The workflow **Release** (`.github/workflows/release.yml`, #50) does the rest on every release: all CI checks, then the migrations, then a deploy of the signer and the engine on Fly and of the console on Cloudflare, in that order.

1. Create three PostgreSQL databases: the main database, the item store and the signer's own.
   - Keep them separate.
   - Put the signer's own on another server than the item store where the platform allows it. Restored from a backup together with the item store, it would no longer notice a rolled-back receipt chain.
2. In GitHub, create the environment `release` (the one releases deploy from):
   - require a reviewer, and limit it to the release branches;
   - give it the secrets `MAIN_OWNER_URL`, `ITEM_STORE_OWNER_URL` and `SIGNER_DB_OWNER_URL`: each database's owner address, direct, not pooled;
   - give it `FLY_TOKEN_ENGINE` and `FLY_TOKEN_SIGNER`: a deploy token of each app (`fly tokens create deploy -a <app>`);
   - give it the secret `CLOUDFLARE_API_TOKEN` and the variables `CLOUDFLARE_ACCOUNT_ID` and `ALLOWED_EMAILS` (section 3).

   No app holds an owner address.
3. Run **Release** (Actions, Run workflow) and approve it. GitHub's reviewer approval is the human's approval of a deploy here, not a passkey signature (maintainer's decision). Its migration step runs `ops/db/migrate.sh`, which:
   - applies the item store, signer and main migrations, then the console's schema `web` as its own role `console_owner`, which can log in only while they run;
   - gives every component role that cannot log in yet a login and a random password;
   - stages each resulting URL as a secret of the Fly app that uses it (`fly secrets import --stage`, so nothing restarts), and stores the console's two in its Hyperdrive configurations on Cloudflare (`ops/cloudflare/console.mjs`, section 3):

| App | Secret | Role and database |
|---|---|---|
| `sunshine-engine` | `SUPERVISOR_DATABASE_URL` | `arb_supervisor` on main |
| `sunshine-engine` | `DATABASE_URL` | `arb_strategy` on main |
| `sunshine-engine` | `ITEM_STORE_SUPERVISOR_URL` | `item_supervisor` on the item store |
| `sunshine-engine` | `ITEM_STORE_ENGINE_URL` | `item_engine` on the item store |
| `sunshine-signer` | `ITEM_STORE_URL` | `item_signer` on the item store |
| `sunshine-signer` | `SIGNER_DB_URL` | `signer_state` on its own database |
| `sunshine-console` | `MAIN_DATABASE_URL`, in Hyperdrive `sunshine-console-main` | `arb_console` on main |
| `sunshine-console` | `ITEM_STORE_URL`, in Hyperdrive `sunshine-console-items` | `item_console` on the item store |

   Nobody sees a password: it goes from the run to the app's secrets or the Hyperdrive configuration, masked in the log.
4. The same run then deploys the three apps, and each Fly deploy takes up the secrets staged for it; the console's Hyperdrive configurations take effect at once. The first time, finish sections 3–5 before running it, except the approval passkey, which is registered on the console once it runs. Until it is configured the signer and the engine start and refuse every approval (the signer says so in Telegram). Then register it on the console and give it to both: `APPROVAL_PASSKEY` on the engine (setting a secret restarts it) and `passkey` in the signer's `signer.json`, followed by a restart of the signer. Deploys are refused from 08:55 to 09:20 UTC, unless the run is started with `force`.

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
| The Cloudflare token can edit Workers scripts and Hyperdrive in one account and nothing else (no zone, no DNS), and is set only on the two steps that use it | to be set up with the secrets; in place (`release.yml`) |
| The maintainer's GitHub account uses a passkey or a second factor | to be checked by the maintainer |
| The owner addresses are set only on the two steps that need them (migrate, take-back), not on the job, so installs and actions run without them | in place (`release.yml`) |
| Every third-party action in `release.yml` is pinned by commit, so a moved tag changes nothing | in place (`release.yml`) |
| The lockfiles (`pnpm-lock.yaml`, `apps/engine/uv.lock`) fix every dependency that runs with the owner addresses: `migrate.sh` runs `pnpm` and `uv run` with them present, so a dependency change is a change to what reads them, reviewed as one | in place; dependency updates need that review |

What each role may do:
- `item_console` reads items, receipts, approvals, registrations and order requests, and may only append approvals, registrations, key requests and order requests. It cannot write an item or a receipt, or change or remove any row.
- `arb_strategy` (the strategy processes) reaches the risk state and the rows beside the order path only. It cannot reach the strategies, their sealed keys, manifests and code, or the console's schema.
- `arb_console` reads the strategies, manifests, code, settings, enable requests, the public columns of `strategy_secrets` (never `sealed`), the accounts, and the risk files the supervisor publishes from the release (`risk_files`). It may only append what agents submit, and can change or remove none of the engine's rows.
- `signer_state` alone reaches the signer's tables. No other role, the item store's included, can connect to or read them.

The signer uses LISTEN, so its item store URL must be the direct (non-pooled) address.

## 3. Console (`sunshine-console`)

The console is a Cloudflare Worker on the Workers free plan. **Release** builds and deploys it
(`wrangler deploy`, section 2); nothing deploys it by hand.

**What the free plan allows, and how the console stays inside it.**
- Every request may use 10 ms of CPU. So the console renders nothing on the server: its pages
  are static files, served by Cloudflare without running the Worker and without counting as
  Worker requests ([static assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)).
  The Worker runs only the API, the server functions the pages call, and MCP.
- People sign in with a passkey only: a password's hash costs more CPU than one request may use.
- Every database query goes through Hyperdrive, which allows 100,000 a day for the whole
  account and then fails every query until 00:00 UTC
  ([Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/)).
  When that happens a page says so ("今天的数据库查询额度已用完…"), and an agent is told so in
  English. The agents together may cause at most `MCP_QUERIES_PER_DAY` (40,000) of them a
  day; see "Connecting an agent" below for the arithmetic. No page polls: a page reads again
  only when the person acts on it.

**The databases must accept connections from the internet.** Hyperdrive connects from
[Cloudflare's IP address ranges](https://www.cloudflare.com/ips/), which every Cloudflare
customer shares ([Hyperdrive FAQ](https://developers.cloudflare.com/hyperdrive/reference/faq/)).
So the two database servers either accept every address, or, where the platform has a
firewall, only those ranges. Neither keeps out someone with a Cloudflare account of their
own: the ranges are not this console's. What that means:
- anyone can try to log in to the two databases' servers; a role's password is what stops
  them. Each component role's password is 32 random bytes made by the release (section 2),
  and the owner addresses' passwords must be as strong;
- allowing only Cloudflare's ranges, where possible, still keeps out the rest of the
  internet; the engine and the signer on Fly need their own way in (Fly's private network, or
  their own addresses);
- the servers must require TLS (Hyperdrive refuses a server without it), so passwords and
  data never cross the internet in clear;
- the console's two roles can do only what section 2 lists, so a leaked console URL cannot
  write an item, a receipt or an approval, or read a sealed key;
- watch the servers' logs for failed logins; a platform that can limit connection attempts
  per address should.

**Setting it up, once.**
1. Create a Cloudflare account (the free plan is enough) and note its account id
   (dashboard, Workers & Pages, right-hand column).
2. Create an API token (My Profile, API Tokens, Create Custom Token) with only
   **Account · Workers Scripts · Edit** and **Account · Hyperdrive · Edit**, for this one
   account, with no zone permissions. In the GitHub environment `release`, store it as the
   secret `CLOUDFLARE_API_TOKEN`, the account id as the variable `CLOUDFLARE_ACCOUNT_ID`, and
   the allowed emails (comma separated) as the variable `ALLOWED_EMAILS` (the workflow Enroll
   reads it; it is not secret).
3. Make both database servers reachable from the internet with TLS (above).
4. Run **Release**. Its migration step stores the console's two database URLs in the
   Hyperdrive configurations `sunshine-console-main` and `sunshine-console-items`, with the
   query cache off; its deploy step puts their ids into the Worker and deploys
   `sunshine-console`, at `https://sunshine-console.<your subdomain>.workers.dev`.
5. In the dashboard, open the Worker `sunshine-console`, Settings, Variables and Secrets, and
   add as secrets: `BETTER_AUTH_URL` (the address above, or your own domain),
   `BETTER_AUTH_SECRET`, `ALLOWED_EMAILS` (the same list), `SIGNER_INTAKE_PUBLIC_KEY` and
   `SUPERVISOR_INTAKE_PUBLIC_KEY` (all from `ops/keys/sunshine-keys.sh`). Later deploys keep
   them. The database URLs are not among them: the Worker gets those from Hyperdrive.

Removed in this version: the console's Fly app, `apps/web/Dockerfile`, `apps/web/fly.toml` and
`FLY_TOKEN_CONSOLE`; once the Worker runs, delete the Fly app `sunshine-console`
(`fly apps destroy sunshine-console`). Also removed earlier: `ENGINE_URL`,
`ENGINE_CONTROL_TOKEN`, `WEB_DATABASE_URL` and `WEB_DATABASE_OWNER_URL` on the console;
`CONTROL_DATABASE_URL`, `ENGINE_CONTROL_TOKEN`, `ENGINE_CONTROL_HOST`, `ENGINE_CONTROL_PORT`
and `REMOTE_SOCK_DIR` on the engine. Unset them (`flyctl secrets unset ...`); they are read by
nothing.

**Signing in.** There are no passwords. A person signs in with a passkey (**用通行密钥登录**),
and gets a passkey only through a one-time link:
1. On your own computer: `bash ops/enroll/sunshine-enroll.sh https://<console address>`. It
   needs only `openssl`, `od` and `base64` (the file can be copied on its own, like
   `sunshine-keys.sh`). It prints a token's SHA-256 and the link `/enroll#<token>`.
2. On GitHub, run the workflow **Enroll** (Actions, Run workflow) with your email and the
   SHA-256, and approve it. It refuses an email outside `ALLOWED_EMAILS` and anything but 64
   hexadecimal characters, and stores only the hash, valid for 30 minutes. It never sees the
   token, so its inputs and log reveal nothing that can be used.
3. Within 30 minutes, on the device that should hold the passkey, open the link and press
   **创建通行密钥**. The link is redeemed once, by one statement; the email is checked against
   `ALLOWED_EMAILS` again; the passkey is stored before any session exists, and you are then
   signed in. Every failure says "这个链接已失效，请重新生成".

A second passkey (another device, or one lost) takes a new link the same way. A session alone
cannot add one: the pinned passkey plugin cannot confirm a new passkey with an existing one,
so every registration needs a link. Deleting or renaming a passkey has no route.

Whoever can start a run in the environment `release` can enroll a passkey for an allowed
email and sign in to the console. That is the same people who can already deploy every app
(section 2), so it adds no one; on this free private repository it includes anyone with
write access, agents included. Signing in still approves nothing: approvals need the
approval passkey, which stays separate.

**The approval passkey.** Once signed in, open **通行密钥** (passkey) and create the approval
passkey (**创建通行密钥**). Copy the credential id and public key it shows. It lives on the same
site as the sign-in passkey, so the browser's passkey list may show both: sign in with the one
named with your email, and approve with "approver". An approval signed with the sign-in
passkey is refused on the page at once, saying so.

Optional settings: `MCP_REQUESTS_PER_MINUTE` (60), `MCP_ORDER_REQUESTS_PER_MINUTE` (6) and
`MCP_QUERIES_PER_DAY` (40000), the limits on agents over MCP; see "Connecting an agent" below.

**Measuring the console's CPU on Cloudflare (workflow CF CPU test).** Workers on the free
plan get 10 ms of CPU per request; a local run cannot show what Cloudflare counts. The
workflow **CF CPU test** deploys the console as a Worker of its own,
`sunshine-console-cputest`, on workers.dev, with its own two Hyperdrive configurations
(`sunshine-console-cputest-main` and `-items`), runs the rehearsal (`ops/rehearsal/run.sh`)
against it, reads each request's CPU time from Workers Logs (`$workers.cpuTimeMs`), writes a
table per kind of request to the run's summary, and then deletes that Worker and those two
configurations, also when a step failed. It names no other Worker. To run it, once:

1. A throwaway PostgreSQL server reachable from the internet over TLS, and a role on it with
   **CREATEDB** and **CREATEROLE** (a free Neon or Supabase project's default role has both);
   no superuser is needed. The rehearsal creates its three databases (`itemsim`, `mainsim`,
   `signersim`) and the component roles with that role as their owner. Paste the URL as
   the service gives it: the test starts from the database it names (else `postgres`), or
   from the one the environment variable `CPU_TEST_DATABASE_NAME` (not a secret) names, and
   drops the URL's own options in favour of its own TLS settings. Every
   connection uses TLS (`sslmode=require`), and the signer and the console's Node clients
   also check the server's certificate against Node's built-in list of public certificate
   authorities: a certificate signed by a provider's own authority fails. PostgreSQL 16 or
   later. Three of the rehearsal's checks of #50 (component passwords unchanged
   by a second run, a password kept by take-back, no generated password in the server's log)
   read `pg_authid` or the server's log, which only a superuser can; without one they say
   "not checked", and CI's rehearsal still runs them. Nothing of the real databases goes on
   this server.
2. A Cloudflare API token (**My Profile → API Tokens → Create Token → Custom token**), for
   the account only, no zone permissions, expiring in 2 days: **Account → Workers Scripts →
   Edit**, **Account → Hyperdrive → Edit**, and **Account → Workers Observability → Read**
   (the telemetry query API accepts that one for reading Workers Logs).
3. In GitHub, **Settings → Environments → New environment** `cf-test`. Under **Deployment
   branches and tags**, choose **Selected branches and tags** and add only
   `claude/console-cloudflare-workers`. Add three environment secrets:
   `CLOUDFLARE_API_TOKEN` (step 2), `CLOUDFLARE_ACCOUNT_ID`, and `CPU_TEST_DATABASE_URL`, the
   role's URL without a database name (`postgresql://user:password@host:5432`).
4. **Actions → CF CPU test → Run workflow** on that branch.

Each secret is given only to the steps that use it: the token and the account id to the
steps that talk to Cloudflare, the database URL to the two rehearsal steps. The rehearsal's
keys and passwords are throwaways made for the run and stay on the runner. Afterwards delete
all four: the token (**API Tokens → Delete**), the throwaway database server, the
environment's three secrets, and the environment `cf-test`. If a run was cancelled before its
last step, check **Workers & Pages** and **Hyperdrive** for anything named
`sunshine-console-cputest` and delete it by hand.

## 4. Engine (`sunshine-engine`)

1. Secrets: `SUPERVISOR_DATABASE_URL` (main database as `arb_supervisor`),
   `DATABASE_URL`
   (main database as `arb_strategy`, for the strategy processes: wardens, remote hosts'
   relays, the built-in strategy's live node; never the owner), `ITEM_STORE_SUPERVISOR_URL` (as
   `item_supervisor`), `ITEM_STORE_ENGINE_URL` (as `item_engine`), `SUPERVISOR_MASTER_KEY`,
   `SUPERVISOR_INTAKE_KEY`, `APPROVAL_PASSKEY` (JSON: `credentialId`, `publicKeySpki`,
   `rpId` = the console's host name, `origin` = its URL),
   `SIGNER_RECEIPT_PUBLIC_KEY`, plus the existing Telegram and heartbeat values.
2. **Release** deploys it (section 2); the command in `apps/engine/fly.v2.toml` deploys it by hand. It starts with no strategy running.

## 5. Signer (`sunshine-signer`)

1. Create the volume `signer_data`, then put `signer.json` on it (see
   `apps/signer/config.example.json`): `passkey` from step 3 and the rules. It lists no
   strategy: each is registered when you put it live from the console. Optionally
   `rules.maxOrdersPerDay` caps every strategy's orders per UTC day (`docs/signer.md`).
2. Secrets: `ITEM_STORE_URL` (as `item_signer`, direct address), `SIGNER_DB_URL` (its own
   database as `signer_state`), `SIGNER_MASTER_KEY`, `SIGNER_INTAKE_KEY`,
   `SIGNER_RECEIPT_KEY_SEED`, optionally `SIGNER_HEARTBEAT_URL`.
   An upgrade of a signer that ran before its own database existed: leave
   `SIGNER_STATE_PATH` and `SIGNER_VAULT_PATH` as `fly.toml` sets them. On its first start
   with an empty database the signer imports `state.json` and `vault.json` and renames them
   `*.imported`; check its log for `signer state: imported …`, then keep or delete the
   renamed files yourself. The master key must be the same one the vault was written with.
3. Give the signer a static egress IP (Fly's documentation on egress IPs) so the trade
   key can be bound to it. **Release** deploys it (section 2); the command in `apps/signer/fly.toml` deploys it by hand.
4. The signer's own Telegram bot (`docs/signer.md`, "Telegram"). In Telegram, ask
   @BotFather for a new bot (`/newbot`); it is the signer's alone, never the engine's.
   Create a private group or use a direct chat with the bot, send it one message, and read
   the chat id and your own numeric user id from `https://api.telegram.org/bot<token>/getUpdates`
   in your browser. Turn on two-step verification for your Telegram account. Then set the
   secrets `SIGNER_TELEGRAM_TOKEN`, `SIGNER_TELEGRAM_CHAT_ID` and `SIGNER_TELEGRAM_USER_ID`
   (only that user's taps on the buttons count), and allow `api.telegram.org` outbound from
   the signing machine. Without the token or chat id the signer runs and logs to standard
   error only; it says so once at start. Expect `签名机已启动` in the chat after a deploy.
5. `approval_hold_seconds` in `signer.json` (default 10) is how long every approved item,
   registration and trade key waits before it takes effect, so you can undo the approval.
   Only a deploy changes it. The console needs no copy of it: the signer writes a `held`
   receipt that says when the hold ends, and the console shows 已批准 · 持有期内 with that
   time until the next receipt (`applied`, `undone` or `refused`).

## 6. Strategies and exchange keys

The option seller is started from its template; any other strategy is proposed by an agent
(below). Both are manifests, approved the same way.

On the console's **策略** (strategies) page, **从模板新建** (new from template) takes the
strategy's id, its OKX subaccount, the subaccount's **UID** (子账户 UID), its settings file
and check time (empty keeps the file's time), the risk file and the manifest's limits.

The UID is OKX's account id of the subaccount, digits only. It is the `uid` OKX's
`GET /api/v5/account/config` reports for any key of that subaccount (docs/findings.md); in
OKX's web app it is the UID shown for the subaccount in the main account's sub-account list
and on the subaccount's own profile (the exact screen was not checked; the API's value is
the one that counts). It goes into the manifest, so your passkey approves it with
everything else; the review page and the signer's Telegram confirmation show it next to the
subaccount's name. Every key entered later is checked against it: the signer and the
supervisor each ask OKX which account a key belongs to, and refuse a key of another account
or of the main account. **提交审核** stores the template's code, the
settings and the manifest in the main database, as submitted by you, and opens the
manifest's review page. The form cannot raise a cap: the signer and the gate still apply
`config/risk*.yaml` and their own rules. Within a few seconds the supervisor makes the
strategy's item key and the page offers **用通行密钥批准并上线** (approve and put live with
passkey). Read the page (below), then approve. The signer verifies your passkey itself,
holds the registration like any approval and only then trusts that item key.

In OKX, for each strategy's subaccount, create two API keys: a trade key with Read and
Trade only (no Withdraw), bound to the signer's egress IP; a read-only key with Read only,
bound to the engine's egress IP. The console's key pages do not repeat this; the signer and
the supervisor check it and refuse a key that is anything else, or that belongs to an
account other than the manifest's subaccount UID. A refused read key is shown on the
**密钥** page with the reason (拒绝原因) and sent as an alert; a refused trade key is the
signer's receipt and Telegram message. Start with demo-trading keys (`ARB_ENV=demo`, signer `env: preview`).

On the console's **密钥** (keys) page, open the strategy, fill in one key per slot of its
manifest, and approve with your passkey. The keys are encrypted in your browser before they
leave it, each trade slot's key to the signer and each read slot's key to the supervisor,
and neither is ever shown again. A strategy's keys are its own: a new strategy on a
subaccount gets new keys, never those entered for an earlier one. Then:

- the signer's bot shows the request with two buttons and applies it after the hold
  (`approval_hold_seconds`; **撤销** drops it, **立即生效** applies it at once), then edits the
  message to `trade key <fingerprint> stored and enabled`, or why it refused (it asks OKX
  first and refuses a key that can withdraw, cannot trade or has no bound IP). Without
  Telegram it logs the same line after the hold;
- the supervisor logs `read key <fingerprint> stored`, and starts the strategy once every
  read slot has its key.

**用通行密钥下线** (take off with passkey), on the strategy's row, revokes the item key at the
signer, which cancels the strategy's working orders, and stops it. Open positions stay as
they are. Nothing is redeployed.

**Switching the option seller to the template.** Strategies the console of version 1 added
are listed under **已停用（旧版）**: they can no longer run, by any path, and they hold no
subaccount, so the seller started from its template may use the same subaccount (`sma`),
with keys of its own.

A strategy registered by version 1 that still holds a position cannot close it through the
signer: the signer refuses every version 1 item, and a close by the template instance must
name one of its own opens. Close that position yourself at the venue (OKX, the subaccount's
positions) before the template instance can start on that subaccount. Until then the start
check below holds the instance back and its warden says why in the chat.

To move the money strategy onto the template:

1. Wait until between cycles: after the day's expiry (08:00 UTC) and before the next check
   time, so no open or close of the old strategy is under way.
2. Take the old app off: stop `sunshine-live` (`flyctl scale count 0 -a sunshine-live`), so
   it places nothing more.
3. Make the subaccount flat: in OKX, `sma` holds no position and no working order. Close or
   cancel by hand whatever is left (above).
4. Set `ARB_ENV=live` on the engine (`apps/engine/fly.v2.toml`, `[env]`, then a deploy you
   approve), so the supervisor and the strategy read OKX's live endpoints, not the demo ones.
5. On the console's **策略** page, **从模板新建** with id, subaccount `sma`, the settings and
   limits; **提交审核**, read the review page and **用通行密钥批准并上线**. The signer holds
   the registration, then applies it.
6. On the **密钥** page enter the subaccount's new trade and read keys (made as above, live
   keys this time) and approve them with your passkey. The strategy starts once its read
   key is stored and the start check finds `sma` explained; its first open goes out at its
   next check time.

### Reading the console

The pages carry data and state only, no instructions; this section is where the instructions
are. The console's text is Chinese; labels are quoted here as the pages show them. The same
navigation is at the top of every page: **审批** (approvals), **策略** (strategies), **密钥**
(keys), **Agents** and **通行密钥** (passkey).

- **The short code.** Whenever you sign something (an order approval, a registration, a key
  request), the page shows its short code in large type, with "已发送" beside it once it has
  gone. The signer's Telegram message shows the same code. Compare the two during the hold
  (`approval_hold_seconds`, 10 seconds by default); if they differ, press **撤销** in Telegram
  before the hold ends. On an order's approval page the code is there before you sign:
  compare the line (`#<nonce> <code>`, and `原单 <code>` for a close, reprice or cancel)
  with the signer's message and approve only if they are the same. A request that carries
  only read-only keys goes to the supervisor, which checks it and logs the result; there is
  no hold to watch.
- **A red line** is a reason the page offers no passkey button, one line per reason. "不可签署"
  beside a manifest's code means such reasons are listed at the end of that page. Do not
  work around one.
- **Buttons that appear when you point.** Second-rank actions (**用通行密钥下线**,
  **换发令牌**, **吊销**) stay out of view until the pointer is over their row or the
  keyboard focus is inside it (Tab reaches them). On a touch screen they are always shown.
- **Light and dark** follow your system setting.

### Strategies an agent proposes

An agent proposes a strategy through the console as a manifest (`contracts/schemas/manifest.schema.json`),
with a code bundle and settings when it is hosted. The console stores each by
the hash of its content in the main database (`manifests`, `code_bundles`,
`strategy_settings`), and nobody can change or remove a stored row, not even the database
owner. The console records which agent submitted each and shows an agent only its own.
An agent may also ask for its manifest to be enabled; that only puts it on the console's list
(`enable_requests`) and changes nothing else. No two strategies share a subaccount:
the console refuses a manifest in another strategy's subaccount, and the supervisor and
the signer each refuse to put one live there, from what each holds. A row left by the
retired version 1 console holds none. One agent may have at
most `AGENT_MAX_STRATEGIES` strategies (20) and store at most `AGENT_MAX_STORED` versions
(500); raise them on the console if an agent needs more.

Nothing an agent submits runs. The supervisor starts an agent strategy only after it has
verified your passkey over a registration that carries the manifest, has found that exact
manifest stored, and, for hosted code, the code bundle and settings at the hashes the
manifest names, and the risk file in the release with the hash it names. A new version of a
manifest is a new hash; the approved one keeps running until you approve the new one, and
the new one must name the approved one as `previous`. Keys follow the approval: a read key
is accepted only for a `read` slot of the approved manifest, and the strategy waits until
every read slot holds one.

### Approving an agent's strategy

The order is always: approve the manifest, enter the keys its slots name, and only then
does the strategy start. You can enter the keys as soon as the approval is sent: the signer
keeps a key request until the approval has left its hold, and a strategy's first order
until its trade key has left its own (`docs/signer.md`).

1. **审批** lists, under "Agent 申请上线的策略", each version an agent asked
   you to look at: the agent's name, the strategy, hosted (托管) or remote (远程), and the manifest's short
   code. "已过期" means the version does not replace the one approved now; it cannot be signed
   and the agent must submit it again.
2. Open one. The page shows who submitted it, the mode (hosted: its code runs on this
   service; remote: it runs on the agent's machine and sends order requests), the subaccount,
   every key slot with its venue, access and the machine that will hold it, every limit, the
   caps of the risk file the manifest names (parsed from the file itself; the whole file is
   shown under them), the hosts it may reach ("无" when it reaches no outside
   host), and under **与已批准版本的差异** what differs from the approved version: the old value struck
   through, then the new one, coloured when a limit became looser. "首个版本" means
   nothing was approved for this strategy before. For a hosted strategy it
   also shows every file of the code, a line-by-line difference from the approved code, and
   the settings with their difference. Read all of it: this is the review of that exact
   version.
3. Your browser recomputes the manifest's hash, the code bundle's, the settings' and the
   risk file's from what it shows. If one does not match, or the version is stale, the page
   says which and offers no passkey button. The risk file is checked against the copy in the
   release the engine runs; the page cannot tell you whether the release is the right one.
4. Press **用通行密钥批准并上线** (approve and put live with passkey). Every hash was recomputed in your browser;
   your passkey signs this manifest, and the signer and the supervisor check it again. The
   signer's Telegram message then shows `启用策略 <code>`, `策略描述 <code>` and, for hosted,
   `代码 <code>`. Compare them with the codes at the top of the page (the large one is the
   registration's, shown as "已发送") during the 10-second hold; if one differs, press 撤销 in
   Telegram.
5. Press **录入密钥** (or **密钥**, then the strategy). The page lists the slots of the
   approved manifest. Enter a key for each: a trade slot's key is sealed to the signer, a
   read slot's to the supervisor, both in your browser, and neither is shown again. A read
   slot shows "待录入" or "已录入" with the stored key's fingerprint. A trade slot shows
   "此处不可见", because only the signer knows its vault; its Telegram message says when the
   key is stored. Slots can be entered one at a time. The strategy starts when every read
   slot holds a key; the signer refuses its orders until the trade slot does.
6. **策略** shows each agent strategy as 待审批, 待录入密钥
   (and which read slot), 已上线 or 未上线. **用通行密钥下线** there signs a disable that
   names the live manifest's hash.

Built-in strategies keep their own form on **策略** and the typed form on **密钥**.

What the rows under **限额** mean. The signing machine enforces each, or its own rule where
that is tighter, and an agent strategy can only sell to open and buy back to close.

| Row | Meaning |
|---|---|
| 可交易品种 | Only instruments whose name starts with one of these prefixes (`BTC-USD-*`). |
| 单笔最大张数 | Most contracts in one order. |
| 限价偏离标记价上限 | How far a limit price may sit on the unfavourable side of the mark price. |
| 每日新开单数 | New orders in one UTC day. Closes and cancels are not counted. |
| 最大持仓张数 | Most contracts open at once, over all instruments, working orders counted as filled. |
| 最大持仓币量 | Most of the coin open at once: contracts times the venue's contract size, working orders counted as filled. |

The rows under **风控上限** are the values of the risk file, one per key; "未启用" is a cap
left empty in the file. A key the page has no label for is shown as written, in monospace.
The block under the rows is the file itself, comments included.

| Row | Key | Meaning |
|---|---|---|
| 交易所 | `venue` | Trades on this venue only. |
| 可交易的品种类别 | `allowed_families` | Only these instrument families. |
| 卖出名义价值上限 | `max_leverage` | Short notional at most this many times the account's equity. |
| 每日新开仓次数 | `max_open_cycles_per_day` | Most new positions in a day. |
| 每日下单数 | `max_orders_per_day` | Most orders in a day. |
| 行情最长延迟 | `max_data_age_secs` | No order on market data older than this. |
| 卖价低于标记价上限 | `max_sell_discount_to_mark` | A sell is priced at most this far below the mark price. |
| 买价高于标记价上限 | `max_buy_premium_to_mark` | A buy is priced at most this far above the mark price. |
| 保证金率预警线 | `margin_ratio_alert` | Alert when the margin ratio reaches this. |
| 保证金率停机线 | `margin_ratio_halt` | Halt when the margin ratio reaches this. |
| 单日亏损停机线 | `max_daily_loss_ratio` | Halt after losing this share of equity in a day. |
| 浮亏强平线 | `emergency_close_loss_ratio` | Buy the position back at once when its floating loss passes this share of equity. |
| 每日对账时间 | `reconcile_time_utc` | When positions are reconciled with the venue each day. |
| 风控检查间隔 | `sample_interval_secs` | How often risk is sampled. |
| 框架下单频率上限 | `engine.max_order_submit_rate` | NautilusTrader's own gate on order submissions, as count/hh:mm:ss. |
| 框架改单频率上限 | `engine.max_order_modify_rate` | NautilusTrader's own gate on order changes, as count/hh:mm:ss. |
| 单笔最大下注额 | `max_stake` | Most staked on one order. |
| 每个市场窗口下单数 | `max_orders_per_window` | Most orders in one market window. |
| 每个市场窗口成交数 | `max_trades_per_window` | Most trades in one market window. |
| 每日成交数 | `max_trades_per_day` | Most trades in a day. |
| 单日亏损停止线 | `max_daily_loss` | No new order after losing this much in a day. |
| 最低余额 | `min_balance` | No order that would leave the balance under this. |

### Connecting an agent (MCP)

An outside agent works through the console's MCP endpoint, `https://<console>/api/mcp`
(Streamable HTTP; MCP revision 2026-07-28, and the 2025 revisions for older clients).

1. Open **Agents** in the console. Give the agent a name, a token lifetime in days (1 to
   365) and its scopes: **读取** (read: its own strategies, versions and order outcomes),
   **提交** (propose: submit code and manifests, ask for enabling), **下单** (trade: send order
   requests for an approved remote strategy). Tick only what it needs; 下单 is off until you
   tick it.
2. The page shows the token once ("仅显示一次"), and under it the address the agent sends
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

What an agent can do with it: list and read its own strategies, manifest versions, code and
settings; submit a code bundle; submit a manifest; ask you to enable a version; send an order
request for an approved remote strategy and get its outcome in the answer; read an order by
its request id. There is no tool that approves, enables, disables, enters a key or changes
a limit, and a token is not a console sign-in. Everything an agent sends still waits for
your passkey.

The console refuses an agent beyond `MCP_REQUESTS_PER_MINUTE` requests a minute (default 60),
and beyond `MCP_ORDER_REQUESTS_PER_MINUTE` order requests a minute (default 6), and says so in
the refusal. On top of that, all agents together may cause at most `MCP_QUERIES_PER_DAY`
database queries a day (default 40,000); past it every agent is refused until 00:00 UTC.
The counters live in one Durable Object (`McpLimits`), so every console instance counts the
same minute and the same day, and a deploy keeps the day's spending. If the counters cannot
be reached, nothing is let in.

Why 40,000: Hyperdrive on the free plan allows 100,000 queries a day for both databases
together, and the console's own pages need the rest. Measured queries per MCP call (most
seen): `initialize`, `tools/list` and the like 5; most read tools 6 to 8; `list_strategies`
10 plus about 7 per strategy; `submit_code_bundle` 11; `get_strategy` 16;
`submit_order_request` up to 63, because it waits up to 5 seconds for the outcome. So
40,000 is about 6,000 ordinary calls, or about 630 order requests, a day for all agents
together. The budget is charged after each call with what it really used. When Hyperdrive's
own quota is spent anyway, MCP answers say so in English and the console's pages in Chinese.

Every request of an authenticated agent is one row of `web.mcp_audit`: when, which identity
and token, the method and tool, how it ended, and a summary of the arguments (ids and hashes
as they are; code, settings and any other content only as a SHA-256 and a size). The table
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
  `request_id`. Their `parent` names the `request_id` of the open; the process finds that
  order the same way.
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
approved and enabled it as a remote strategy, and that the slot is one of its trade slots,
then writes the request to the item store (`order_requests`) as the order's first state,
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
  lets out only the manifest's hosts, by name, on port 443, to public addresses.
- **warden** (uid 10001): holds the risk gate, the `OrderRouter`, the item key and the read
  key of the manifest's first read slot. It takes order requests from the code over a
  second socket and checks each against the manifest and the gate.
- **hosted code** (its own uid): a NautilusTrader node (`arb.hosted.runner`) that loads the
  approved strategy class by import path. No database connection and no key but its read
  key. New network, mount, IPC and UTS namespaces, so the only way out is the two sockets;
  `/proc` shows it only its own processes; `/tmp`, `/run`, `/home`, `/root`, the other
  strategies' directories and every path in `HOSTED_HIDE` are empty to it; its code is
  read-only under `/sandbox/code`. A control group of its own bounds the strategy as a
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

The node's only execution client (`arb.hosted.exec_client`) turns the strategy's order
commands into order requests on the warden's socket; the process holds no trading client
and no trade key. Its market data comes from the framework's OKX data client through the
egress proxy. That client takes a proxy only as a TCP address, so the network namespace
has its own loopback, up, and the runner relays `127.0.0.1` to `egress.sock`
(`arb.hosted.relay`). The loopback reaches nothing but the strategy's own processes, and
the relay decides nothing: the proxy outside still refuses every host the manifest does
not name. A manifest whose strategy reads OKX market data must therefore list
`www.okx.com` and `ws.okx.com` (and `wspap.okx.com` for the demo environment) in `hosts`.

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
2. tries the whole confinement on a test child;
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
or signal another process, leave by any way but the proxy, write their code, exhaust
memory, CPU or processes, find a secret in a file) and for the one thing they may do: hand
an order to their warden. The venue's public API and the warden are stood in for
(`arb.hosted.fake_okx`; a warden that records the request and places nothing), so the test
needs no network and no key.

**What is not confined, for you to accept:** no system call filter (seccomp) is applied, so
hosted code may make any system call its uid and namespaces allow; the kernel is the
boundary, and a kernel flaw reachable from an unprivileged process would reach past it.
Hosted code can also read the image's world-readable files (the Python runtime, the engine's
source, the release's config); the start-up scan checks that none holds a secret.

### Writing a hosted strategy

Hosted code is an ordinary NautilusTrader strategy for the pinned version (`2.0.0rc9`): a
`Strategy` subclass and its `StrategyConfig`, in a bundle of Python files. The runner adds
it to its node with `ImportableStrategyConfig`, as the built-in strategies are loaded.

- **`code.entry`** names the strategy class as `module:Class`. Its config class is found by
  convention: the same name with `Config` appended, in the same module (`strategy:Seller`
  is configured by `strategy:SellerConfig`).
- **Settings** are the manifest's settings object, handed to the config class as keyword
  arguments. JSON values only.
- **What it may use:** everything a strategy has in a live node. Instruments of the risk
  file's families are in the cache at start, with the venue's own multiplier, minimum size
  and tick; `subscribe_quotes` and the other data subscriptions; the clock and timers; the
  cache; the portfolio. The account it sees is the one its warden reads (equity in the
  settlement currency), refreshed every half minute. For other HTTPS the process has
  `HTTPS_PROXY` set, which `urllib`, `httpx` and `websockets` follow.
- **Orders** are the framework's own calls. Each becomes an order request to the warden,
  where the manifest's limits, the risk gate and the `OrderRouter` decide:

  | Call | Becomes | Comes back as |
  |---|---|---|
  | `submit_order` of a limit SELL | sell to open | `OrderSubmitted`, then `OrderRejected` (with the reason) or `OrderAccepted`; later `OrderFilled`, `OrderCanceled` or `OrderExpired` |
  | `submit_order` of a limit BUY | buy to close an earlier sell | the same |
  | `modify_order(price=...)` | a new price for a working sell | `OrderUpdated` or `OrderModifyRejected` |
  | `cancel_order` | cancel of a working sell | `OrderCanceled` once the venue confirms, or `OrderCancelRejected` |

  `OrderAccepted` means the warden took the order and handed it to the signing machine,
  which may still wait for a human's approval; an order the signing machine or the venue
  then turns down ends as `OrderCanceled`. A buy closes the sell named by
  `submit_order(order, params={"parent": "<the sell's client order id>"})`, or else the
  latest sell placed on the same instrument. The request id is the order's client order
  id (for a modify or cancel, the command's id). It goes into the signed item, and a
  request id that already has an item is answered with that order and never placed twice.
  An order the gate refused left nothing behind, so the same order submitted again is
  judged again. Under `DRY_RUN` an order that passes the gate is reported as rejected with
  `dry run: ...` and no item is written.
- **What it cannot do:**
  - import anything but the Python standard library, the image's libraries (NautilusTrader
    and the engine's other pinned dependencies) and its own bundle; nothing is installed
    for it;
  - reach any host but those in its manifest's `hosts`, on port 443;
  - place anything but sell-to-open and buy-to-close limit orders: market orders, order
    lists, a buy with no earlier sell, and a change of quantity are rejected; a buy cannot
    be repriced or cancelled once placed;
  - write files (its directory is read-only and nothing else is writable), or read any
    key but its read-only one;
  - use a request id starting `warden-`: those are the warden's own orders.
- **Settings the config class does not read.** Given settings its config class refuses,
  the framework makes the config without arguments and sets each setting on it as an
  attribute, without a word. A class that must refuse an unknown setting checks
  `vars(config)` in the strategy's `__init__` too, as `arb.runtime.hosted_seller` does.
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
  monitor (every `sample_interval_secs` of the risk file), the daily reconciliation at
  `reconcile_time_utc` (the venue's positions against what the strategy's orders filled;
  a difference halts), and the trading state, which only tightens. When the monitor calls
  for a forced close, the warden cancels the strategy's working orders and buys each short
  back itself, through the same gate and `OrderRouter`: one order at a time, naming the
  open it closes, at the ask but never above mark plus `max_buy_premium_to_mark`. A close
  waiting for its approval is never repriced, so a human approving it never has it voided
  under them; once the signing machine has sent it, it follows the ask at most every 30
  seconds, each reprice asking only for what is left of it. While it runs, the warden
  refuses every order of the code's but a cancel. What it cannot fix alone (a refusal, a
  short no open of the strategy's explains) it says once and then every 15 minutes while
  it lasts. A halt written to the main database (by the operator's bot, the supervisor
  or a human) pulls the strategy's working orders too.
- **Beside its orders**, the warden offers the code two things, through
  `arb.hosted.facilities`:
  - `recall(key)` and `remember(key, value)`: a small memory across restarts, this
    strategy's rows only, in the main database (`strategy_state`). Keys are 1 to 64 of
    `A-Z a-z 0-9 . _ -`, values text of at most 4096 characters, at most 64 keys;
    `remember(key, None)` forgets one. The main database is off the order path: when it
    does not answer, both raise `MemoryUnavailable`, and a strategy that relies on its
    memory must then not open.
  - `notify(text)`: a message to the operators' chat, at most 1000 characters and 20 an
    hour, shown under `📝 策略代码的消息 · <strategy>` so it never looks like one of the
    platform's alerts. False when refused.
- **A strategy starts only on a subaccount its own orders explain.** Before its warden (or
  a remote strategy's host) opens the order socket, it reads the subaccount's positions and
  working orders from the venue. A position whose size differs from what the strategy's
  items filled, or a working order that is not one of its items (placed by hand, by another
  app on the same subaccount, or left by an earlier path that wrote no items), holds the
  strategy back. The warden says why once, then every 15 minutes, while its risk layer runs
  on. It starts the strategy as soon as the subaccount is explained. So a strategy is put
  live on an empty subaccount, or one only its own earlier orders filled: for the
  built-in seller, between cycles, after expiry, with the old app taken off first.
- **The built-in option seller is a hosted template** (`contracts/templates/sma_strike.json`),
  started from the console's **从模板新建**. A bundle of one file runs it:

  ```text
  from arb.runtime.hosted_seller import HostedSeller as SmaStrike
  from arb.runtime.hosted_seller import HostedSellerConfig as SmaStrikeConfig
  ```

  with `code.entry` `strategy:SmaStrike`. It decides as the built-in strategy does (signal,
  expiry and strike choice, sizing, the daily cycle, the chaser's prices; `arb.core`), from
  the settings file `strategy.sma_strike.yaml` in the release; the manifest's settings may
  name another file (`settings_file`) or another check time (`check_time_utc`, `HH:MM`). It
  reads the index's daily closes and the option chain from OKX's public REST endpoints
  through its egress proxy, so its manifest lists `www.okx.com`; its equity and positions
  are the ones its warden reports. Which day it has decided it keeps with `remember`
  (`decision`); when that memory cannot be read it does not decide. Its decisions and its
  own alerts reach the chat through `notify`. After a restart it cancels every order still
  working in its node (an open may still wait for its approval) and decides only once the
  warden has confirmed each. It reads OKX's demo endpoints unless `ARB_ENV=live`; the live
  app's supervisor must set `ARB_ENV=live`, which it passes on to the strategy.
  Its chaser steps, and spends its patience (`open_timeout_secs`), only while its order is
  at the venue, as the signer's receipts tell it; a new price is a reprice of the same open
  (`modify_order`), which waits for your approval like any item, so while every order needs
  approval the seller chases at the pace you approve. An open you undo, or leave to expire
  unapproved, ends its day: it says so once and sends no other open that day.
- **What the operator does to it** acts at the warden and needs nothing from the code: a
  pause refuses its opens (closes and cancels still go through), and a close request is the
  warden's own forced close, as above. Each fill the signer's receipts show is recorded and
  announced by the warden, under the strategy's name, as are its alerts. The warden
  publishes the account it reads (`strategy_accounts`) for the operator's bot.

A minimal bundle, `strategy.py`, with `code.entry` `strategy:Seller` and settings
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

- A request id that became an order stays that order for good. After the signing machine
  rejects an item, or you undo its approval, the agent or the hosted code needs a new
  request id for a new attempt.
- An order request is decided once. A request the gate refused, or one no host took up in
  time (its host taken off or restarting), keeps that answer; a new attempt needs a new
  request id.
- Every remote strategy's host runs under the same unprivileged uid on the engine machine
  and reads requests from the item store as `item_engine`, each for its own strategy only;
  a host refuses a request for another strategy or slot. Whatever reaches a host still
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
