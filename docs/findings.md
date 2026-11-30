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
That understates what the venue quotes, most of all before 2022: the chosen strike sat
2.25% from the average on the long period. With every weekly strike quoted (spacing 250,
500 or 1000 by spot level, untraded strikes priced at the nearest traded volatility) the
gap is 0.64%. Both are without bid-ask spread; the real figure lies between, nearer the
second.

| Rule, 2019-07 to 2026-11, 1x | Traded contracts only | Every strike quoted |
|---|---|---|
| 14 days, daily check | 6.2% a year, -25.1% | 16.0% a year, -20.1% |
| 14 days, plus a 21:00 check, reopen at once | 14.9%, -13.2% | 14.1%, -19.1% |
| 14 days, plus a 21:00 check, reopen next 09:00 | 6.6%, -22.0% | 15.6%, -17.1% |
| 7 days, daily check | 7.2%, -34.2% | 11.8%, -31.5% |

- **The three-year figures above are conservative for the same reason**: with every
  strike quoted the 14-day rule returns 13.1%, 25.0% and 13.0% in 2024, 2025 and 2026.
- **A second check at 21:00 does not raise the return** once every strike is quoted. It
  lowers the worst day from -10.0% to about -7%. The large gain it shows on traded
  contracts only does not survive, so it is not evidence for a change.
- **March 2020 cost nothing.** The put was bought back on 2020-02-26 when spot crossed
  its strike; a call was held through the fall from 7,366 to 5,406.
- **Losses come from fast moves against the held option.** Days when spot moved more
  than 5% toward the strike are 106 of 2,707 and sum to -176%; all other adverse days
  sum to -193%, favourable days to +487%. The worst day was 2019-10-26: spot up 24.6%
  against a short call, -10.0%.
- **The 15% emergency line** fired on no day at 1x with every strike quoted.

### What was tried against fast moves (2026-11-30)

Same script, every weekly strike quoted, 14 days, daily check, 2019-07 to 2026-11. The
unchanged rule gives 16.0% a year, -20.1% drawdown, worst day -10.0%.

| Change | Return a year | Max drawdown | Worst day |
|---|---|---|---|
| Buy the option 5% further out | 4.1% | -12.7% | -6.1% |
| Buy the option 10% further out | 6.6% | -17.3% | -7.3% |
| Buy the option 20% further out | 11.3% | -19.6% | -8.7% |
| Open only when implied volatility is 5 points over 14-day realized | 16.4% | -15.6% | -10.3% |
| Open only when the 90-day volatility rank is at least 20% | 18.3% | -17.5% | -7.2% |
| Open only when the fear and greed index is 25 to 75 | 17.2% | -14.1% | -10.2% |
| Skip the day after a 4% move | 13.9% | -23.8% | -9.5% |

- **A bought wing costs more than it saves.** The breach rule already buys the short
  option back at the next check, so the wing pays off only inside one day and gives up
  a third to three quarters of the return every other day. At 2x with a 10% wing the
  result (12.8%, -32.4%) is worse than 1x without one.
- **No entry filter is a clear improvement.** Four of ten lower the drawdown by
  three to six points at about the same return, but only one of those lowers the worst
  day, each is better in the first half of the period and worse in the second, and
  picking the best of ten overstates what it will do next. None is adopted.
- The wing is priced at the volatility of the nearest traded strike with no bid-ask
  spread, which flatters it: far strikes are the widest quoted.

Demo caveat seen on the first run: with spot 13% under the average, the demo book had no
quote at the strikes near the average, so the service correctly skipped the day. The
live book was quoted (0.0011 / 0.0012 at the same strike). Demo will skip more days than
live would.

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
| Polymarket reference prices | On 2026-11-30 the venue moved price data to PolyBolt (`wss://ws-live-v2.polymarket.com/ws`); the old public endpoint answers only with a notice. Experiment: every provider answers `auth_required` without API credentials, and bad credentials answer `auth_invalid`. Per the venue's docs Chainlink prices also need a Chainlink key and Pyth or Binance do not; neither was exercised with real credentials. Whether the pinned adapter's streams still work was not tested. |
| Simulated venue cannot settle OKX options as loaded | Experiment: without an index instrument named after the coin the position stays open with one warning; with it, settlement is correct (zero out of the money, intrinsic value in the money). |

## Not done

- **A live order cycle on streamed quotes with real keys.** Everything on the live path was
  run without credentials; orders, fills and the held-position watchlist were exercised
  only against the simulated venue.
- **Margin-ratio lines** stay unset in `config/risk.yaml` until a human sets them.
- **Strategy state through the framework** (`on_save` / `on_load`): it works with Redis
  over TLS or Postgres without; our own PostgreSQL tables are used instead.
