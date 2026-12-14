# Findings against the framework and the venue

Checked on 2026-11-26 against NautilusTrader `2.0.0rc9` (installed stubs, upstream source
at that tag, and runs against OKX demo **public** data). Nothing here was exercised with
OKX credentials, so every statement about orders, fills and account data is still
unverified until a demo order runs.

## First answers (2026-11-26)

| Question | Answer | Status |
|---|---|---|
| Does OKX demo support BTC-USD option orders, with usable quotes? | Demo lists 812 BTC-USD options; 465 are two-sided, including 33–59 per weekly expiry. Displayed size is often 1 contract, so a 100-contract order will fill slowly or partially. Order placement itself is untested. | Quotes verified; orders unverified |
| Which delta convention, and how to get Black-Scholes? | The stream carries both; each contract gets one message per convention, and we keep the one marked `BLACK_SCHOLES`. | Verified |
| Contract multiplier, minimum size, tick | Multiplier 0.01 BTC, lot and minimum 1 contract, tick 0.0001 BTC, inverse, settles in BTC, expires 08:00 UTC. Always read from the instrument, never hard-coded. | Verified on demo |
| What happens to settings a strategy's config class refuses? | `add_strategy_from_config` first calls the config class with the settings; if that raises, it makes the config with no arguments and sets each setting as an attribute, and the strategy runs. A misspelt setting is then ignored without a word. Checked by experiment (`tests/test_hosted_seller.py`); the docs are silent. | Verified on `2.0.0rc9` |
| How does a strategy cancel an order? | `Strategy.cancel_order(client_order_id)` and `modify_order(client_order_id, ...)` take the `ClientOrderId`; passing the order raises `TypeError`. An order the node learned from reconciliation without a claim belongs to no strategy, and `orders_open(strategy_id=...)` does not find it. | Verified on `2.0.0rc9` stubs and by test |
| What does expiry look like in the framework? | No event at all. The settled position lingers in the framework cache. We take positions from OKX's own positions endpoint and treat "the venue shows flat" as settlement done. | From source and docs; unverified live |

## Platform checks for v2 (2026-12-08)

Read from the vendors' current docs; nothing here was run against a real account yet.

| Question | What the docs say | Consequence for the design |
|---|---|---|
| OKX: is a repeated `clOrdId` rejected? | Unique only among pending orders; once an order is filled or canceled the same `clOrdId` is accepted again, and a query returns the latest match. Up to 32 case-sensitive alphanumerics. | Not an idempotency key on its own. The signer records "sent" locally before sending and queries by `clOrdId` before any resend. `clOrdId` is the first 32 hex digits of the item hash. |
| OKX: how long can an order be queried? | Order history covers 21 days, but a canceled order with no fill is kept for 2 hours only. | An item expires within one hour, so a resend is never decided on a query older than the 2-hour window. |
| OKX: can bills give start-of-day equity? | Bills list every balance change with the balance after it (`bal`), for 7 days, 3 months, or since 2021 by archive. | Only the cash balance. The equity of a coin-margined option account also holds the options at mark, which bills do not carry. The signer snapshots equity at 00:00 UTC in its local storage and measures the day's loss from it; with no snapshot it only tightens. |
| OKX: can a key's permission and bound IP be read? | `GET /api/v5/account/config` returns `perm` (for example `read_only` or `read_only,trade`) and `ip` (empty when unbound) for the requesting key. | The signer refuses a trade key with no IP or with `withdraw`; the process manager refuses a read key that is not `read_only`. |
| OKX: can a key tell which subaccount it belongs to? | `GET /api/v5/account/config` returns `uid` ("Account ID of current request") and `mainUid`; "the current request account is sub-account if uid != mainUid". It returns no subaccount name; the name-to-uid list (`/api/v5/users/subaccount/list`) is a main-account call. | A strategy's enable carries the subaccount's `subaccount_uid` (issue #77; the manifest did before); the signer and the supervisor refuse a key whose `uid` differs from it or equals its `mainUid` (issue #48, A2). |
| OKX: do sub-accounts trade coin-margined options? | Not stated. Self-trade prevention applies across the master and all its sub-accounts; order rate limits are per sub-account. | Two strategies on the same option cannot cross each other. Option trading in a sub-account still needs an experiment. |
| Fly: is there a fixed egress IP? | App-scoped static egress, per region, $3.60 a month per IPv4; kept across deploys until released; with several IPs a machine gets one at random; a new machine may wait before it uses it. | One IP pair for the signer app only. The signer checks `ip` above at start and refuses to trade until OKX accepts its key. |
| Fly: are volumes backed up? | Daily snapshots, kept 5 days by default (1 to 60); data written since the last snapshot is lost if the host fails. | A restored volume holds an older chain head, which reads as a mismatch: the signer only tightens until a human resumes with a passkey. |
| Neon: connection limits per role under the pooler? | PgBouncer in transaction mode keeps one pool per role and database, each up to 90% of `max_connections`; all share `max_connections`. `LISTEN`/`NOTIFY` and `SET` need the direct connection. | A role cannot starve others below that cap only if it is given a `CONNECTION LIMIT`; the docs are silent on how that interacts with the pooler. Command listeners use the direct connection. |
| iPhone: passkeys and push from a web console? | Passkeys in Safari since iOS 16, ES256 keys, no attestation. Web Push since iOS 16.4, only for a web app added to the Home Screen, and permission must follow a tap. | The signer verifies WebAuthn assertions over P-256, not Ed25519, and cannot tell which device made a passkey. The console is installed to the Home Screen to get push. |

Sources: OKX V5 API reference (www.okx.com/docs-v5/en); Fly.io docs on static egress IPs and
volume snapshots; Neon docs on connection pooling; WebKit blog posts "Web Push for Web Apps
on iOS and iPadOS" and "WebKit Features in Safari 16.0".

## Hosted code as a NautilusTrader node (2026-12-09)

Checked against the installed `2.0.0rc9` package and its docs, each by experiment.

| Question | Finding |
|---|---|
| Can a Python execution client be registered on a live node? | Yes. `nautilus_trader.live.clients` ships `ExecutionClient` and `ExecutionClientFactory` (docs: "Python Adapter Interface"), and `LiveNodeBuilder.add_exec_client` takes them. Experiment: a client that only overrides `_connect`, `_submit_order`, `_modify_order` and `_cancel_order` receives the strategy's commands, and its `generate_order_*` calls reach the strategy as order events. This is separate from the execution-algorithm gap below. |
| What must such a client report before orders flow? | An account state. Without one the framework's risk engine denies every order ("No account available for risk checks"). |
| How long may an order stay unconfirmed? | With reconciliation off, an order left `SUBMITTED` was rejected by the engine after about 30 seconds with reason `INFLIGHT_TIMEOUT` (the docs describe retention under `RetainUnresolved`; it was not what happened). The hosted client therefore reports `OrderAccepted` as soon as the warden has taken the order. |
| Does the OKX adapter's `proxy_url` cover HTTP and WebSocket? | Yes, both, with an `http://host:port` proxy (HTTP CONNECT). Seen at a recording proxy: `CONNECT www.okx.com:443` for the instrument requests and `CONNECT ws.okx.com:443` for both streams. `http+unix://` is refused as malformed; `unix://` and `socks5://` fail to connect. A Unix-socket proxy therefore needs a loopback relay. |
| Does a node run inside the hosted confinement? | Yes: own uid, new namespaces, read-only directory, no writable home, default limits. Through the real egress proxy it loaded 841 instruments from OKX's public API and received quotes and index prices; timers fired. About 150 MB resident, 65 to 75 MB charged to the control group, 7 or 8 threads on 4 CPUs. Under a 1 GiB address-space limit it ran with a peak of 950 MB of reservations; unlimited it reserves about 1.8 GiB. |
| Whose certificates does the adapter trust? | Its HTTP client accepts an authority given in `SSL_CERT_FILE`; its WebSocket client (both transport backends) does not, and fails after the handshake with any privately issued certificate while it works with a publicly trusted one. The docs are silent. The stand-in venue for tests therefore serves its streams without TLS behind the proxy. |

## A hosted strategy's storage and lifecycle (2026-12-13, #77)

Checked against the installed `2.0.0rc9` package by experiment, before building anything.

| Question | Finding |
|---|---|
| Can a confined hosted strategy keep its orders and positions with `on_save` / `on_load`? | No. A `LiveNode` built with `with_load_state(True)` and `with_save_state(True)` and no cache database logs "Cache has no database backing, load_state=true and save_state=true will have no effect", and over two nodes in a row neither `on_save` nor `on_load` was called. The backing needs Redis (with TLS) or PostgreSQL (without TLS, see below), and a hosted process reaches no database. Its storage is therefore the warden's small key-value store in the main database (`strategy_state`, the `recall` / `remember` calls on `orders.sock`), which the strategy already had. |
| Can the platform stop and resume a strategy on a live node? | Yes. A `DataActor` on the same node, from a timer, calls `strategy.stop()` (the strategy's `on_stop` runs) and later `strategy.resume()` (`on_resume` runs, the strategy is `RUNNING` again); both run on the node's thread. A SIGTERM to `node.run()` stops the node gracefully and runs `on_stop`. The hosted runner adds such an actor (`sunshine/lifecycle.py`), which asks the warden whether the strategy is HALTED. Its native base takes at most a config when it is created, so a subclass with other arguments overrides `__new__`. |
| Does `Strategy.stop()` cancel the strategy's clock timers, and can the strategy set or cancel a timer in `on_stop` / `on_resume` when the platform's actor calls them? | No, and no. The timer the strategy set in `on_start` survives `stop()`: after `resume()` it fires again without being set anew. Whether it also fires while the strategy is stopped was not observed, so the option seller skips its ticks while it is not running. Touching the clock from `on_stop` while the lifecycle actor's own timer callback runs fails with `RuntimeError: Already mutably borrowed` (the node's clock is borrowed for that callback). Evidence: `test_after_a_halt_and_a_resume_the_seller_decides_again_on_fresh_reads` (`apps/engine/tests/test_hosted_seller.py`), which resumes the seller with no new timer and sees it decide again. |

## Hosted code imports only the platform interface (2026-12-13)

| Question | Answer |
|---|---|
| Does NautilusTrader offer a way to load a strategy with a restricted import context? | No. `ImportableStrategyConfig` and `add_strategy` import by path in the node's own interpreter; nothing in the `2.0.0rc9` stubs or docs restricts what the imported module may import. The confinement does it instead: inside a hosted strategy's mount namespace the directory the service's code is installed from (`/app/src` in the image, installed editable by `uv sync`) is a tmpfs holding only the platform interface `sunshine`, bound back read-only, and the release's contracts are empty (`arb.supervisor.sandbox.hide_project`). |
| Can the interface be bound back once the directory above it is covered? | Yes. A descriptor opened with `O_PATH` on the interface before the tmpfs is mounted stays usable, and `mount("/proc/self/fd/N", target, MS_BIND)` binds it at the same place inside the tmpfs. Checked as root in a fresh mount namespace: `python -I -B` there finds `sunshine` and not `arb`, and `import sunshine.runner` loads NautilusTrader and only `sunshine.*` of the service. The supervisor's start-up probe checks the same in its confined test child, and the self-test's hostile strategy tries to import `arb.*`. |

## Framework gaps, with evidence

Checked on 2026-11-28 against the source and docs at tag `v2.0.0rc9`, and by experiment
where marked.

| Gap | Evidence |
|---|---|
| OKX account state carries no venue equity or margin ratio | Source: `parse_account_state` reads `cashBal`/`availBal` and `imr`/`mmr`; `totalEq`, `mgnRatio`, `upl` are deserialized and dropped; the margin ratio only reaches a log line. Docs agree. `Portfolio.equity` exists but is computed by the framework. |
| No expiry event for options on a live venue | Source and docs: the OKX adapter emits no `InstrumentClose`; a settled position is closed by reconciliation at its entry price. |
| PostgreSQL client without TLS | Source: `sqlx` is built without a TLS feature. Experiment: an SSL-only local server rejects it and the process aborts. Redis is the other backend and supports TLS. |
| Cache reserves full history for every instrument it hears a status for | Source: `Cache::add_instrument_status` creates a deque of `tick_capacity` (default 10,000) per instrument, and the OKX adapter emits a status for every instrument in an instruments push, in or out of the configured families. Experiment on 2026-12-05: replaying pushes through a local relay costs about 0.7 MB per new contract (938 contracts: 185 MB to 982 MB); the settlement push at 08:00 UTC took a keyless local node from 190 MB to 2.5 GB and killed the 1 GB live machine every day. With `tick_capacity=16` the same replay ends at 160 MB. |

## Not done

- **A live order with real keys through the v2 path.** Orders, fills and receipts were
  exercised against the rehearsal's fake OKX only.
- **Strategy state through the framework** (`on_save` / `on_load`): it works with Redis
  over TLS or Postgres without; a hosted strategy keeps its book through its warden instead.
