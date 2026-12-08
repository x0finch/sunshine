# The signing machine: what it does

One line per behaviour, kept current with the code in `apps/signer` (#39). The human steps
are in `v2-setup.md`.

## Its own database (#39 B9)

- The signer keeps its state, its trade keys and its own copy of every item in a PostgreSQL
  database that only its role `signer_state` can reach (`SIGNER_DB_URL`). No other role, the
  item store's included, can connect, read or write there. There is no `state.json` or
  `vault.json` any more.
- Each record read from the item store's `items` table is stored as it came, keyed by its
  position there, before any check (state `received`). A record over 16 KiB is kept only as
  its size and refused.
- Every later step, a refusal at the first check included, is a transition of that stored
  row. The signer acts only on its own copy; approvals are still read from the item store
  and verified against the copied item's id.
- A transition, the receipts it seals and anything it changes besides (a spent nonce, the
  chain head) are one transaction. The receipts then go to the item store. A receipt sealed
  but not yet there when the process stopped is delivered at the next start, provided it
  continues the item store's chain; otherwise the signer halts.
- Before the venue is called, the item is committed as being placed. After a crash at any
  point after that, the signer asks the venue about the order before it sends it again.
- The order an item puts at the venue is kept with its row as placed: a reprice's size is cut
  to what its parent left unfilled before the venue sees it, and a later reprice, after a
  restart too, starts from that size.
- A cancel needs no approval and goes from `received` straight to the venue.
- When the database cannot be reached, the signer places nothing: the process alerts on
  standard error and stops, and Fly restarts it. It never falls back to memory or a file.
- An empty database with receipts already in the item store means the state was lost: the
  signer rebuilds its items from the receipts and only reduces risk until a human resumes.
  An item whose last receipt is `accepted` is asked about at the venue before anything is
  sent: the signer cannot know whether it called the venue.
- Tighten-only, for whatever reason, sends no `open` and no `reprice` that has not reached
  the venue, an approved one included: the item ends `rejected` with the detail "approved but
  not placed: the signer is tighten-only (…)". A `close` and a cancel are still sent; an
  order the venue already has is tracked as usual.
- Trade keys are stored as before: AES-256-GCM under `SIGNER_MASTER_KEY`, the subaccount as
  associated data. The master key never enters the database, and no plaintext key is
  written, logged or sent as a query parameter.
- One-time import: on its first start with an empty database, a signer that finds
  `state.json` or `vault.json` at `SIGNER_STATE_PATH` / `SIGNER_VAULT_PATH` imports them in
  one transaction, rebuilds its items from the receipts once, and renames the files
  `*.imported`. Nothing else reads them; a database that holds anything is never imported
  into.

## Nonces (#39 B1)

- An item whose signature verifies and whose nonce is the expected one uses that nonce up,
  whatever later check refuses it (wrong environment or subaccount, expired, unknown or
  unapproved parent, the signer's rules). The strategy's next item, with the next nonce, is
  accepted.
- A record whose signature does not verify, or whose nonce is not the expected one, uses
  nothing: the expected nonce stays where it was.
- The expected nonce is committed with the transition that spends it, so it holds across a
  restart.

## Withdrawing an item (#39 B2)

- A cancel of an item that still waits for approval needs no approval: the waiting item ends
  `voided` (detail "withdrawn by cancel …"), the cancel ends `canceled`, and the venue is not
  called. A later approval of the voided item does nothing.
- A cancel of an item that is approved but not yet working at the venue is still refused
  ("parent has no live order"); by the rule above it uses its nonce up, so the strategy's
  next item goes through.

## A strategy's own limits (#39 B3)

- A registration (`enable`) may carry `limits`: `instruments` (name prefixes),
  `max_size`, `price_band` (both decimal strings) and `max_orders_per_day`. The passkey
  signature over the registration covers them.
- They only tighten the deploy rules in `signer.json`: an instrument must match both
  lists, and size, band and daily cap are the lower of the two. A limit looser than the
  rule changes nothing.
- They apply to every order the strategy sends (opens, reprices and closes), when the item
  arrives and again after approval, against the venue's mark at that moment.
- A new `enable` replaces them; an `enable` without `limits` leaves only the deploy rules.
  A `disable` drops them. They are stored with the registration in the signer's database
  and hold across a restart.

## Orders per day (#39 B4)

- A cap comes from the strategy's `max_orders_per_day`, from `rules.maxOrdersPerDay` in
  `signer.json`, or from both (the lower wins). Without either there is no cap.
- What counts: each item of the strategy with an `accepted` receipt dated that UTC day,
  except cancels. Closes count. An item that reaches the cap is rejected with
  "<strategy> has reached N orders today (UTC)", on arrival or at approval.
- The count is rebuilt from the receipt chain on every start, so it holds across a
  restart, and starts again at 00:00 UTC.

## The registration contract (#39 B5)

- `contracts/schemas/registration.schema.json` gained the optional `limits` object; a
  registration without it is valid as before, so the engine and console need no change.
- `contracts/vectors/registration.json` is a shared registration with limits. The signer's
  tests validate it, reproduce its id and enforce its limits; the engine's validator
  accepts it.

## A close only reduces what its parent opened (#39 B10)

- A close may only name an item that opens: an `open`, or a reprice whose chain leads
  back to one. A close naming a close, or a reprice of a close, is refused (its nonce is
  spent), tighten-only included.
- A close must name its parent's instrument and trade against its side; otherwise it is
  refused, tighten-only included.
- Closes of one parent add up. A close is refused, on arrival and at approval, when its
  size plus what the parent's other closes take would exceed what the parent filled. A
  close that waits for approval or is at the venue takes its whole size; one that ended
  takes what it filled, so a close canceled unfilled gives its size back. A reprice of a
  close counts as that close.
- The count comes from the item rows in the signer's database, so it holds across a
  restart.
