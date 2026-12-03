# Trend option buying (advice only)

A rule that tells the maintainer when to buy a BTC option and which one. The service
sends a Telegram message; it never places the order.

## 1. The rule

Code: `arb.core.trend` (pure), `arb.runtime.trend_advisor` (the daily run),
`config/strategy.trend_options.yaml` (settings).

Once a day, five minutes after 09:00 UTC:

1. Take the BTC index at 09:00 UTC for the last 250 days and compute its 6-day and 60-day
   exponential averages.
2. If the 6-day average crossed the 60-day one today (it was on one side yesterday and
   is on the other today), there is a signal: up means a call, down means a put. On any
   other day nothing is sent.
3. Rank today's 30-day implied volatility (Deribit's DVOL index at 09:00) against the
   last 365 days. Buy only if it is below the 38th percentile; otherwise the message
   says the cross happened and why it is skipped.
4. Pick the listed OKX option expiring nearest 14 days out (8 to 21), with a
   Black-Scholes delta nearest 0.40 and an offer in the book.
5. The message names the contract, its offer, the cost of one contract, how many
   contracts 2.5% of the account's equity buys, and how many 1,000 USDT buys.

The option is held to expiry: no stop, no adding, no early sale.

## 2. Why advice only

- About six signals a year, so the sandbox would take years to say anything.
- The evidence is one asset: 35 trades on BTC (32% a year, -25% drawdown in the backtest),
  not confirmed on ETH (4.5% a year) and too short on SOL. See `docs/findings.md`,
  "A trend rule that buys options".
- Buying needs an order intent the risk layer does not have (it allows selling to open
  and buying to close). Adding one is a change to the risk layer and its limits, which a
  human decides.

## 3. What it cannot do

- It holds no trading client and no route to the order router. Its inputs are public
  OKX and Deribit endpoints plus the account's equity, read from the poller.
- A failure is retried every five minutes for 45 minutes, then reported once in
  Telegram. Nothing on the order path waits for it.
- Its state is on the live status page (`/status`): the latest verdict, the two
  averages, how dear options are, what it is waiting for, and the last message it sent.
  It is read once at start, so the page is filled even after a late restart.
- It keeps no state: after a restart later than 15:05 UTC it says nothing that day, and
  a restart between 09:05 and 15:05 on a signal day repeats that day's message.
- It does not report how an option it advised ended.

## 4. Differences from the backtest

| | Backtest | Live advice |
|---|---|---|
| Venue | Deribit | OKX |
| Volatility | 30-day at-the-money from option trades | DVOL index (same verdict on 40 of 44 crosses since 2022) |
| Delta | Black-Scholes at the traded volatility | the venue's `deltaBS` |
| Settlement | 09:00 price of the expiry day | the venue's 08:00 delivery price |
