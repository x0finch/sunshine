# Findings against the kickoff spec

Checked on 2026-11-26 against NautilusTrader `2.0.0rc9` (installed stubs, upstream source
at that tag, and runs against OKX demo **public** data). Nothing here was exercised with
OKX credentials, so every statement about orders, fills and account data is still
unverified until M0 runs on the demo account.

## Answers to "find out and report back"

| Question | Answer | Status |
|---|---|---|
| Does OKX demo support BTC-USD option orders, with usable quotes? | Demo lists 812 BTC-USD options; 465 are two-sided, including 33–59 per weekly expiry. Displayed size is often 1 contract, so a 100-contract order will fill slowly or partially. Order placement itself is untested. | Quotes verified; orders unverified |
| How to get 30 daily 08:00 UTC index prices at startup? | Not through the adapter (no index candles). Public REST `history-index-candles`: the open of the intraday candle starting 08:00 UTC. Daily bars open at 16:00 or 00:00 UTC and are useless here. Demo publishes its own index series, a few dollars off live. | Verified |
| How does a component set the engine to HALTED? | It cannot. `2.0.0rc9` has no Python call for the risk engine's trading state. Our risk gate enforces ACTIVE / REDUCING / HALTED itself and pulls working orders on HALTED. | Verified (absence) |
| Which delta convention, and how to get Black-Scholes? | The stream carries both; each contract gets one message per convention, and we keep the one marked `BLACK_SCHOLES`. | Verified |
| Contract multiplier, minimum size, tick | Multiplier 0.01 BTC, lot and minimum 1 contract, tick 0.0001 BTC, inverse, settles in BTC, expires 08:00 UTC. Always read from the instrument, never hard-coded. | Verified on demo |
| Real OKX option fees vs the backtest's 0.03% | Not checked: the fee endpoint needs credentials. | Open |
| What happens to settings a strategy's config class refuses? | `add_strategy_from_config` first calls the config class with the settings; if that raises, it makes the config with no arguments and sets each setting as an attribute, and the strategy runs. A misspelt setting is then ignored without a word. Checked by experiment (`tests/test_hosted_seller.py`); the docs are silent. | Verified on `2.0.0rc9` |
| How does a strategy cancel an order? | `Strategy.cancel_order(client_order_id)` and `modify_order(client_order_id, ...)` take the `ClientOrderId`; passing the order raises `TypeError`. An order the node learned from reconciliation without a claim belongs to no strategy, and `orders_open(strategy_id=...)` does not find it. | Verified on `2.0.0rc9` stubs and by test |
| What does expiry look like in the framework? | No event at all. The settled position lingers in the framework cache. We take positions from OKX's own positions endpoint and treat "the venue shows flat" as settlement done. | From source and docs; unverified live |

## Deviations from the spec, and why

1. **PostgreSQL is not the framework's cache backend.** The wheel's Postgres client has no
   TLS and aborts the process against an SSL-only server such as Neon. Our own tables
   (decisions, fills, equity, risk events, trading state) live in Neon through `psycopg`;
   framework state is rebuilt from venue reconciliation at every start. Revisit when the
   framework ships TLS.
2. **"Halt" is our gate, not the framework's HALTED state** (see above). The framework
   risk engine still runs as a second gate with order-rate limits.
3. **No per-order notional cap in the framework risk engine.** It is keyed by exact
   instrument id, which cannot be listed ahead for weekly options. The leverage rule in
   our gate covers it.
4. **Quotes, marks and deltas come from the framework's streams, for a watchlist only**:
   the expiry today's decision would trade, both kinds, the three listed strikes on each
   side of the moving average, plus anything held (about a dozen contracts). Subscribing
   the whole chain (~300) hit OKX's subscription throttle and starved the feed; 60
   contracts ran clean. A decision can therefore only pick among those strikes; when
   none of them is quoted the day is skipped, where the whole chain might have offered
   one further out.
   Streams have three weaknesses the old chain snapshot did not: a newly subscribed
   contract's fields arrive one by one, the adapter keeps showing a book side that has
   emptied, and a dead book stream looks the same as a quiet book (subscribing again
   does not reliably bring a fresh one). So a decision waits 20 seconds after any new
   subscription and for a mark on every watched contract, and for the contracts money
   depends on (held, or with an order being worked) the book and mark are read from the
   venue's REST API on every poll and win over the streams while fresh.
5. **Reprice is cancel-then-resubmit**, not amend, so two orders can never be live together
   whatever the venue does with an amend.
6. **Price sanity is one-sided**: a sell may not be more than 20% under mark, a buy not more
   than 50% over. A symmetric 20% band would contradict the close cap of 1.5 × mark.
7. **A quote is as old as the newer of its book and mark updates.** The book stream speaks
   only when the top changes; the mark stream arrives every second, so a quiet book on a
   contract whose mark is still arriving is current. This applies to the
   candidates of a decision only; see 4 for the contracts in focus. Freshness of the
   delta is required to open, never to buy back.

## Strategy change (2026-11-27)

The maintainer replaced the delta-selected strategy with the SMA-strike one: strike at
the 30-day average, about one week to expiry, checked daily at 09:00 UTC, bought back
when spot crosses the held strike. `research/ma_strike_real_iv.py` reproduces the
reference three-year result on real Deribit trades (18.0% a year against 17.9%, drawdown
-7.7% against -7.6%, 195 rounds against 196, 65 breach closes against 65). That
replication prices at traded implied volatility with no bid-ask spread, an exact-average
strike and an exact seven-day tenor; with real listed expiries it gives 16.5% and -9.1%.

`research/service_rule_backtest.py` then runs the service's own `decide` on the contracts
that really traded each day (listed expiries, listed strikes, out-of-the-money rule),
three years, 3 bp fees, no bid-ask spread:

| Target tenor (range) | Return a year | Max drawdown | Opens | Breach closes |
|---|---|---|---|---|
| 7 days (4–14) | 9.4% | -9.7% | 195 | 61 |
| 14 days (8–21) | 15.5% | -6.1% | 108 | 41 |
| 14 days, 2x leverage | 32.5% | -12.6% | 108 | 41 |

The configured target is therefore 14 days. Real contracts cost the idealised result
several points: the nearest out-of-the-money strike sits on average 0.6–1.3% away from
the average.

Two more results from the same script:

- **Checking the breach every hour is worse than once a day.** At 1x it gives 7.0% a year
  (reopening at once) or 11.3% (reopening at the next 09:00) against 15.5%, with no
  improvement in the deepest intraday loss: most intraday crossings reverse.
- **Emergency close.** The monitor buys the position back at once when its floating loss
  passes `emergency_close_loss_ratio` of equity, or when the margin ratio falls under the
  halt line. At 2x the worst floating loss in three years was 9.9%, so the configured 15%
  never fired and costs nothing historically; 5% or 7.5% fired 6 and 1 times and lowered
  the return to about 30% with a deeper drawdown. An emergency buy-back is allowed even
  when trading is HALTED, since the gate still checks that it only shrinks a short.

### Seven and a half years (2026-11-30)

`research/long_history_backtest.py` runs the same rule from 2019-07, the period of the
reference author's later charts. The idealised replication (strike exactly at the
average, exact seven-day tenor) gives 11.2% a year, -26.2% drawdown and 488 rounds
against his 12.17%, -24.6% and 493.

The tables above count only contracts that traded in the hour after the check as listed.
That understates the listing, most of all before 2022: on the long period the chosen
strike sat 2.25% from the average and the rule returned 6.2% a year. The long backtest
therefore takes the listing from the venue's own instrument history (0.79% from the
average) and prices a contract that did not trade at the volatility of the nearest
strike that did. The cost of crossing the spread comes from the same trades: takers in
near-the-money options one to four weeks out sold about 3% under the mark in 2019-2020
and 0.5-1% under it since, and bought 0.2-0.9% over it.

| 14 days, daily check, 2019-07 to 2026-11 | Return a year | Max drawdown | Worst day | Growth of 1 |
|---|---|---|---|---|
| 1x, filled at the mark | 13.4% | -21.9% | -12.4% | 2.53 |
| 1x, filled as a taker | 11.9% | -22.0% | -12.5% | 2.31 |
| 1.5x, filled as a taker | 17.6% | -31.6% | -19.4% | 3.34 |
| 2x, filled at the mark | 26.4% | -40.8% | -25.9% | 5.69 |
| 2x, filled as a taker | 23.2% | -41.3% | -24.9% | 4.69 |

Returns compound: every open is sized on the equity of that day.

- **Order size is not modelled, and it is the weak point.** The contract the rule picked
  traded a median of 2 BTC or less in that hour in every year, and not at all on a third
  of the days,
  while a 5 BTC account at 2x needs 10 to 40 BTC. Whether the book would have absorbed
  that at these prices cannot be told from trades. This is Deribit; the live venue is
  OKX, whose option books are thinner.
- **The three-year figures above are conservative for the same reason as the 6.2%**: on
  the real listing the 14-day rule returns 13.2%, 24.2% and 13.1% in 2024, 2025 and 2026.
- **The deepest drawdown is 2021-04-17 to 2021-06-19**, recovered in January 2022. From
  a 2019-07 start the account was last under its starting size in April 2020.
- **At 2x the configured limits are too tight for the long period.** The worst floating
  loss on one position passes 15% three times, and the buy-back it forces lowers the
  return (25.3% against 26.4%).
- **March 2020 cost nothing.** The put was bought back in late February when spot
  crossed its strike; a call was held through the fall from 7,366 to 5,406.
- **Losses come from fast moves against the held option.** Days when spot moved more
  than 5% toward the strike are 108 of 2,707 and sum to -191%; all other adverse days
  sum to -183%, favourable days to +476%. The worst day was 2019-10-26: spot up 24.6%
  against a short call.

### What was tried against fast moves (2026-11-30)

Same script and listing, 1x, filled at the mark. The unchanged rule: 13.4% a year,
-21.9% drawdown, worst day -12.4%.

| Change | Return a year | Max drawdown | Worst day |
|---|---|---|---|
| A second check at 21:00, reopen at once | 15.0% | -18.4% | -7.1% |
| A second check at 21:00, reopen next 09:00 | 12.5% | -22.4% | -8.3% |
| Buy the option 5% further out | 3.9% | -13.1% | -6.5% |
| Buy the option 10% further out | 6.8% | -17.6% | -7.5% |
| Buy the option 20% further out | 10.5% | -21.2% | -12.5% |
| Open only when the 90-day volatility rank is at least 20% | 16.4% | -16.4% | -8.8% |
| Open only when the fear and greed index is 25 to 75 | 15.3% | -14.5% | -8.9% |
| Open only when implied volatility is over 14-day realized | 10.1% | -21.5% | -12.6% |

- **A bought wing costs more than it saves.** The breach rule already buys the short
  option back at the next check, so the wing pays off only inside one day and gives up
  a fifth to two thirds of the return. It is priced with no spread, which flatters it.
- **The 21:00 check helps before 2022 and hurts since**: 40.6% and 46.4% in 2020 and
  2021 against 25.6% and 17.0%, then 1.8% and 7.1% in 2025 and 2026 against 24.2% and
  13.1%. Its buy-back is priced at the morning's volatility, which flatters it on the
  days it matters.
- **No entry filter is adopted.** Two of ten look better on every column, but both earn
  it in the first half of the period and trail in the second, which filter looks best
  changed when the listing was corrected, and the best of ten overstates what comes next.

### Search for a higher return (2026-11-30)

Three independent searches for about 30% a year with a drawdown no deeper than -30%,
without simply raising leverage. Each tuned on 2019-07 to 2022-12, then ran the choice
untouched on 2023-01 to 2026-11, on the real listing with taker costs. Each reproduced
the baseline first. None found it.

| Search | Tried | Chosen on 2019-2022 | Its return there | On 2023-2026 | Unchanged rule, 2023-2026 |
|---|---|---|---|---|---|
| Variants of this rule (`explore_variants_*`) | about 285 | strike 2% toward spot, 45 days, buy back at 90% of premium | 35.4% | 14.6% | 17.8% |
| Other seller structures (`explore_others_*`) | 133 | 0.20-delta strangle, 28 days, close at twice the premium | 30.8% | -10.2% | 17.7% |
| Sizing and timing (`explore_sizing_*`) | about 135 | size so a 15% move costs 12% of equity | 21.8% | 20.9% | 28.0% at the same drawdown |

- **What wins before 2023 does not win after it.** In every search the in-sample leaders
  trailed the unchanged rule out of sample. The sizing schemes that looked best on BTC
  ranked the opposite way on ETH.
- **The premium itself shrank.** Fourteen-day implied volatility less the volatility
  that followed was 5 to 9 points in 2019, 2021 and 2022 and 0 to 3 points since 2023.
  With its spot exposure hedged away the unchanged rule earns 2.5% a year since 2023
  against 18.3% unhedged: its recent return is the moving-average direction, not the
  premium, which is why neutral premium harvesting (hedged straddles, strangles, condors)
  cannot replace it.
- **The honest way to more return is leverage, at a proportional drawdown**: about 1.37x
  gives 16.8% a year as a taker for a -30% drawdown.
- The 30-day window and 14-day tenor were themselves chosen with 2023-2026 in view, so
  the unchanged rule's figures for those years are probably flattered too.

### A trend rule that buys options (2026-12-03)

`research/trend_long_options.py` replicates a rule posted by the reference author: when
the 6-day EMA crosses the 60-day EMA and 30-day at-the-money implied volatility is under
the 38th percentile of its last 365 days, buy the listed option about 14 days out with a
delta nearest 0.40 (a call on a cross up, a put on a cross down), spend 5% of equity on
premium and hold to expiry. Posted: 38 trades in 6.4 years, 39.5% won, +667%, 37.1% a
year, -28.9% drawdown. Ours, on the real listing, bought as a taker, 2020-09 to 2026-11:
35 trades, 40% won, 5.68 times, 32.4% a year, -24.9% drawdown (daily marks).

- **It replicates, and does not hang on its exact settings.** Of 36 neighbouring
  settings (fast EMA 4 to 10, slow 40 to 80, volatility rank 25% to 50%) 34 are
  positive, most between 15% and 45% a year; a slow EMA of 80 is the weak spot (-4% to
  +20%). Every delta from 0.25 to 0.50 and tenor from 7 to 21 days is positive.
- **The evidence is thin all the same.** 35 trades; the mean return a trade is +1.27
  times the premium with t = 2.2, and +0.48 without the best three. Two calendar years
  carry it: +100% in 2023 and +171% in 2026, against -18% in 2022, 0% in 2021 (no trade
  passed the filter for seventeen months) and +3% to +16% in the others. To 2023-08 it
  made 3.3% a year, since then 62.7%.
- **Six trades in ten lose the whole premium**, so a run of four losers costs about 19%.
- **It does not hedge the option seller.** Daily results are uncorrelated (0.03), but on
  the seller's eight worst days the buyer held nothing, and both lost in 2022. On one
  account (seller at 1x, buyer at 5% a trade) the backtest gives 50.8% a year with a
  -33.9% drawdown; with the buyer at 2.5% a trade, 32.7% and -26.9%.
- **On ETH the same rule barely works** (`BACKTEST_CCY=ETH`, same period): 26 trades,
  35% won, 4.5% a year, -36.6% drawdown, t = 0.6, and a loss without the best three
  trades (one put in January 2026 returned 14 times its premium). Neighbouring settings
  are mostly positive but small, with drawdowns to -60%, and the slow EMA that is weakest
  on BTC (80) is the best on ETH. A second asset was the only out-of-sample test
  available, and it does not confirm the BTC result; treat that result as unproven.
- **SOL has too little history to say.** Its USDC-settled options list from 2024-02, so
  the rule runs from 2025-06 only (`BACKTEST_CCY=USDC BACKTEST_UNDERLYING=SOL_USDC
  BACKTEST_LINEAR=1`): 18 trades, 33% won, 1.91 times. Two calls in August 2026 returned
  14 and 21 times their premium; without the best three trades the mean is a loss of 0.6
  of the premium, and every setting with a 40-day slow EMA loses 8% to 30% a year. The
  hour sampled has a median of 26 SOL option trades and none on 45 days.
- **A trend outlasts the option only sometimes.** After a signal the trend held a
  median of 18 days: under 14 days for 17 of 35 signals, over 60 for 10. On BTC a 21- or
  30-day option does slightly better than 14 (36.9% and 35.9% a year, -26% and -23%
  drawdown) and the 30-day result leans less on a few trades (best three 6.9, 6.6 and 6.5
  times the premium; 2022 at -1% instead of -18%). Beyond that it falls: 28% at 45 days,
  19% at 60, 16% at 90. Buying again at expiry while the trend still holds adds 99 trades
  that average +0.39 of the premium against +1.27 for the first purchase, and deepens
  the drawdown to -62% at 5% a trade.
- Not modelled: order size, and the venue's 08:00 settlement price (the 09:00 price of
  the expiry day is used).

Demo caveat seen on the first run: with spot 13% under the average, the demo book had no
quote at the strikes near the average, so the service correctly skipped the day. The
live book was quoted (0.0011 / 0.0012 at the same strike). Demo will skip more days than
live would.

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
| Does NautilusTrader offer a way to load a strategy with a restricted import context? | No. `ImportableStrategyConfig` and `add_strategy` import by path in the node's own interpreter; nothing in the `2.0.0rc9` stubs or docs restricts what the imported module may import. The confinement does it instead: inside a hosted strategy's mount namespace the directory the service's code is installed from (`/app/src` in the image, installed editable by `uv sync`) is a tmpfs holding only the platform interface `sunshine`, bound back read-only, and the release's config and contracts are empty (`arb.supervisor.sandbox.hide_project`). |
| Can the interface be bound back once the directory above it is covered? | Yes. A descriptor opened with `O_PATH` on the interface before the tmpfs is mounted stays usable, and `mount("/proc/self/fd/N", target, MS_BIND)` binds it at the same place inside the tmpfs. Checked as root in a fresh mount namespace: `python -I -B` there finds `sunshine` and not `arb`, and `import sunshine.runner` loads NautilusTrader and only `sunshine.*` of the service. The supervisor's start-up probe checks the same in its confined test child, and the self-test's hostile strategy tries to import `arb.*`. |

## Framework gaps, with evidence

Checked on 2026-11-28 against the source and docs at tag `v2.0.0rc9`, and by experiment
where marked.

| Gap | Evidence |
|---|---|
| OKX account state carries no venue equity or margin ratio | Source: `parse_account_state` reads `cashBal`/`availBal` and `imr`/`mmr`; `totalEq`, `mgnRatio`, `upl` are deserialized and dropped; the margin ratio only reaches a log line. Docs agree. `Portfolio.equity` exists but is computed by the framework. |
| No index candles on OKX | Source: no `index-candle` endpoint or channel. Experiment: the index is not an instrument, OKX rejects the subscription, and perpetual candles differ from the index by about 35 USD. |
| Trading state cannot be set from Python | Source: `set_trading_state` exists only in Rust; no binding. |
| No expiry event for options on a live venue | Source and docs: the OKX adapter emits no `InstrumentClose`; a settled position is closed by reconciliation at its entry price. |
| No execution algorithm for a Python live node | Source: the native TWAP registers on a backtest engine only and slices market orders; OKX "chase" orders cannot be submitted through the adapter. |
| PostgreSQL client without TLS | Source: `sqlx` is built without a TLS feature. Experiment: an SSL-only local server rejects it and the process aborts. Redis is the other backend and supports TLS. |
| Polymarket reference prices | On 2026-11-30 the venue moved price data to PolyBolt (`wss://ws-live-v2.polymarket.com/ws`); the old public endpoint answers only with a notice. Experiment: every provider answers `auth_required` without API credentials, and bad credentials answer `auth_invalid`. On 2026-12-01, with the API credentials of a new unfunded wallet (created by one signed call to `clob.polymarket.com/auth/api-key`), both Pyth and Chainlink prices were served: a two-minute snapshot, then one sample a second. The venue's docs say Chainlink prices also need a Chainlink key; the server did not ask for one. Whether the pinned adapter's streams still work was not tested. |
| Simulated venue cannot settle OKX options as loaded | Experiment: without an index instrument named after the coin the position stays open with one warning; with it, settlement is correct (zero out of the money, intrinsic value in the money). |
| Cache reserves full history for every instrument it hears a status for | Source: `Cache::add_instrument_status` creates a deque of `tick_capacity` (default 10,000) per instrument, and the OKX adapter emits a status for every instrument in an instruments push, in or out of the configured families. Experiment on 2026-12-05: replaying pushes through a local relay costs about 0.7 MB per new contract (938 contracts: 185 MB to 982 MB); the settlement push at 08:00 UTC took a keyless local node from 190 MB to 2.5 GB and killed the 1 GB live machine every day. With `tick_capacity=16` the same replay ends at 160 MB. |

## Not done

- **A live order cycle on streamed quotes with real keys.** Everything on the live path was
  run without credentials; orders, fills and the held-position watchlist were exercised
  only against the simulated venue.
- **Margin-ratio lines** stay unset in `config/risk.yaml` until a human sets them.
- **Strategy state through the framework** (`on_save` / `on_load`): it works with Redis
  over TLS or Postgres without; our own PostgreSQL tables are used instead.
