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
   side of the moving average, plus anything held (about a dozen contracts). Subscribing the whole chain (~300)
   hit OKX's subscription throttle and starved the feed; 60 contracts ran clean.
5. **Reprice is cancel-then-resubmit**, not amend, so two orders can never be live together
   whatever the venue does with an amend.
6. **Price sanity is one-sided**: a sell may not be more than 20% under mark, a buy not more
   than 50% over. A symmetric 20% band would contradict the close cap of 1.5 × mark.
7. **A quote is as old as the newer of its book and mark updates.** The book stream speaks
   only when the top changes; the mark stream arrives every second, so a quiet book on a
   contract whose mark is still arriving is current.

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

Demo caveat seen on the first run: with spot 13% under the average, the demo book had no
quote at the strikes near the average, so the service correctly skipped the day. The
live book was quoted (0.0011 / 0.0012 at the same strike). Demo will skip more days than
live would.

## Not done

- **M2 inside the framework.** The replication above is a standalone script, not a
  NautilusTrader backtest of the service's own code path.
- **Anything needing credentials**: demo orders, fills, fees, account equity and margin
  ratio parsing, reconciliation, settlement. Margin-ratio lines stay unset until the
  venue's ratio is seen on the demo account.
- **Deployment.** Files and workflows exist; no app was created and nothing was deployed.
