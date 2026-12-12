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

## Leaving tighten-only (#48 A4)

- Tighten-only ends only by a human's passkey-signed resume (`contracts/schemas/resume.schema.json`,
  target `signer`), written by the console to the item store's `resumes` table. The signer
  reads only rows with that target; the engine reads only its own.
- The request names the reason it was signed for (`seen`). It is refused when the signer is
  no longer tighten-only for that reason, when the passkey does not verify, when it has
  expired or was made to last more than 15 minutes. Each request acts once: its id is kept
  with the other used request ids in the signer's own database, a refused or undone one
  included. Lost storage loses those ids too; the 15-minute expiry bounds any replay, and a
  signer that lost its storage is tighten-only for a new reason anyway.
- An accepted request is held like every other approval: the Telegram message shows its
  short code (the same one the console shows after signing) and the reason, with undo and
  apply now. An undo in the console (a row in the item store's `request_undos`, #72) ends the
  hold the same way; an undo in Telegram is recorded there too, so the console stops
  counting down. When the hold ends the signer checks the reason again and leaves tighten-only.
- An `open` or `reprice` that tighten-only stopped stays `rejected`; it is never sent after a
  resume. The strategy submits a new order if it still wants one.
- The signer writes its state (`normal`, `tighten_only` or `halted`, and the reason) to the
  item store's one-row `signer_status` table whenever it changes, for the console only. It
  never reads it back.
- A halted signer (its receipt chain does not match) is never resumed this way; the request
  is refused. A human then:
  1. stops the signer (`fly scale count 0`) so it places nothing;
  2. compares the item store's `receipts` with the signer's own copy and finds the first
     receipt that does not verify or does not continue the chain (the halt reason names it);
  3. restores the item store's receipts from the signer's own copy, or, if the signer's own
     database is the one damaged, empties it so the signer rebuilds from the receipts;
  4. starts the signer again. It comes up tighten-only ("local storage was lost") or normal,
     and a tighten-only signer is resumed with a passkey as above.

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
- What counts: each `open` of the strategy, or reprice of an open, with an `accepted`
  receipt dated that UTC day. A close, or a reprice of a close, neither counts nor is
  refused by the cap (maintainer's decision); a cancel never counts. The other limits still
  apply to a close. An item that reaches the cap is rejected with "<strategy> has reached N
  orders today (UTC)", on arrival, at approval or when its hold ends.
- The count is rebuilt from the receipt chain on every start, so it holds across a
  restart, and starts again at 00:00 UTC.

## The registration contract (#39 B5)

- Version 1 registrations carried optional `limits`; version 1 is retired (see "Version 1
  is retired" below). A version 2 registration carries the whole manifest, whose limits are
  required. `contracts/vectors/registration.v2.json` is the shared case: the signer's tests
  validate it, reproduce its id and enforce its manifest's limits.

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

## Telegram, the hold, undo and place now (#39 B7)

- The signer has its own bot (`SIGNER_TELEGRAM_TOKEN`, `SIGNER_TELEGRAM_CHAT_ID`,
  `SIGNER_TELEGRAM_USER_ID`). Without the token or chat id it runs as before and says so
  once at start; without the user id no tap counts.
- Every text a human reads is in `apps/signer/src/zh.ts`, in Chinese. The first line of
  every item message is the nonce and the short code, e.g. `#128 7Hq3vKxP`. The short code
  is the item id's 32 bytes in Base58 (Bitcoin alphabet), first 8 characters
  (`src/shortcode.ts`, shared vectors in `contracts/vectors/short_code.json`).
- What is sent: the digest when an item starts waiting (built from the checked body; never
  for a cancel or a refused item, never again after a restart); one line when an item is
  refused at its first check, refused at approval, expired or withdrawn while it waits; the
  confirmation with the buttons **撤销批准** (undo) and **立即下单** (place now) when a passkey
  approval verifies, then that message edited to its outcome (placed, undone, refused,
  expired, withdrawn, not placed), which removes its buttons; alerts. Nothing for working,
  fills, filled or canceled.
- Every approved item, open, reprice and close alike, is held for `approval_hold_seconds`
  (default 10) before anything reaches the venue; a reprice's parent is not canceled during
  the hold. A receipt `accepted` is written at approval.
- Undo inside the hold: `voided` (detail "approval undone"), no venue call. Place now
  inside the hold: the rules are checked again at once and the item placed, or `rejected`.
  The first valid tap wins. A tap on an item not in its hold (still waiting, placed, ended,
  unknown) is answered and changes nothing. While the signer is halted every tap is
  answered "签名机已停止（收据链不符），不做任何改动" and nothing else happens.
- The console's 撤销批准 (#72) records an undo in `request_undos` under the item's id, with no
  signature. The signer reads it each tick and voids an item in its hold exactly as the button
  does. An undo of an item that has left its hold changes nothing; one recorded while the
  item still waits voids it once it is approved.
- When the hold ends the rules are checked again, then the item is placed. An item that
  expires during the hold ends `expired`; an open or reprice meeting tighten-only is not
  placed; a strategy's cancel voids a held item like a waiting one; a halted signer places
  nothing and edits nothing but says "not placed".
- A restart inside the hold starts the full hold again, with a fresh message with buttons
  ("签名机重启，等待期重新开始"): the hold's end is kept in memory only, so it can only get
  longer.
- Only callback queries are read, by long polling (`getUpdates`); the signer still opens no
  port. A tap counts only from the configured chat and user; any other is ignored and
  reported as an alert at most once per sender an hour. Taps are acted on in the tick, one
  at a time with everything else.
- Sending never delays an order: one queue, a 5-second timeout per call, no retry; a failure
  is logged to standard error. The queue holds at most 200 calls; past that, plain lines
  (digests, refusals) are dropped and logged, while confirmations, their edits and tap
  answers are always queued. Refusal lines are capped at 5 a minute; the rest are counted
  and summed up in one line ("前一分钟另有 N 条记录被拒绝，未逐条发送。"). Any detail taken from a
  record or the venue is put on one line, control characters removed, at most 200
  characters. Alerts still go to standard error every time, and to
  Telegram at most once a minute for the same text.

## Registrations and trade keys are held too (#39 B8)

- A registration (enable or disable) and a trade-key request arrive already passkey-signed,
  so there is no waiting for approval: once verified, the signer sends the confirmation
  (kind, strategy, subaccount, the request's short code, and for an enable the config
  hash's short code and the limits it sets: instrument prefixes, maximum size, price band,
  opens per UTC day, or that it sets none; never key material) with the buttons **撤销** (undo) and **立即生效**
  (apply now), and applies nothing for `approval_hold_seconds`.
- During the hold of an enable, that strategy's new items wait unchecked: no receipt, no
  digest, no other strategy delayed. When the enable applies they are checked and their
  digests sent; when it is undone they are refused as unregistered. A strategy being disabled stays registered with its orders working, and a key
  request is neither opened, nor checked with the venue, nor stored.
- When the hold ends or apply now is tapped, it is applied exactly as before: the registry
  entry (a disable cancels the strategy's working orders), or the key opened, checked with
  OKX and stored. A registration that has expired by then is refused.
- Undo drops it for good: a registration is passed over by the signer's cursor (registration
  ids are unique in the item store), a key request is marked used and deleted from the item
  store, and the message is edited to say so.
- Registrations apply in order: while one is held, the ones after it wait. Held requests are
  kept in memory only; the request stays where it was (the cursor before a registration, the
  key request in the item store), so a restart verifies it again and holds it in full.
- A request that fails verification is an alert, as is a key the venue's check refuses.

## Version 1 is retired (#40 D10)

- A version 1 registration (enable or disable), key request or item is refused: an alert
  for a registration or key request, a `rejected` receipt for an item, each saying
  `version 1 is retired: …`. A version 1 item is refused before its nonce is checked, so it
  spends nothing.
- A strategy a human put live by version 1 before stays in the signer's `registry` without
  a manifest. Every item it sends, of either version, is refused with a receipt saying so,
  and it holds no subaccount: a version 2 registration of another strategy may take its
  subaccount. Its keys are not inherited: the new strategy's keys are entered for its own
  manifest's slots.
- Each strategy in the deploy config must name its trade `slots`; a config without them
  does not start.

## Strategies registered by a manifest (MVP batch 2, epic #40 S1, S2)

- A version 2 registration (`contracts/schemas/registration.v2.schema.json`) carries the
  strategy's whole manifest. The signer checks the schema and the rules a schema cannot
  express, computes the manifest's hash itself, verifies the passkey over the registration's
  id, and only then holds it like any registration. It keeps the manifest with the
  strategy's item key in its `registry` table (`manifest` column); the manifest's
  `subaccount`, trade slots and `limits` are what it enforces.
- A new enable for a strategy that is live by a manifest must name that manifest in
  `previous`; a disable must name the live manifest's hash. Anything else is refused, so an
  older approval cannot come back while it has not expired.
- A version 2 enable is refused when its subaccount belongs to another strategy: one live
  there, from the config or a registration, or one with a manifest approved there, even if
  taken off since (it may still hold positions). A strategy put live by version 1 holds no
  subaccount: it can never trade again (below), and the engine's start check refuses a new
  strategy whose venue state its own items do not explain.
- The same holds for the manifest's `subaccount_uid`, the account every key check compares
  with: an enable is refused when another strategy's last approved manifest names the same
  uid, whatever either subaccount's name ("subaccount uid … belongs to …"), and when the
  strategy's own last approved manifest names another uid ("… trades in subaccount uid …; a
  new subaccount is a new strategy"). Only a manifest names a uid, so a strategy from the
  deploy config or version 1 holds none.
- Items of such a strategy are version 2 (`item.v2`): `slot` must be one of the manifest's
  trade slots, and a reprice, close or cancel uses its parent's slot.
- **One item per request (#40 D11).** A version 2 item carries its strategy's `request_id`.
  The signer keeps, in its own database (`request_ids`), every request id each strategy has
  used and the item that used it, and refuses another item of that strategy with the same
  one: a `rejected` receipt whose detail reads `request id … was used before, by item …`.
  The item store has a unique index for the same (`items_strategy_request_id`); the signer
  does not rely on it.
  - The check comes right after the signature and the nonce, so only an item the strategy
    signed, with the expected nonce, can use a request id up or be refused for one. It uses
    it up whatever later check refuses it, as with the nonce, and the item store would
    refuse the second item anyway. The refused item uses its nonce up too, so the
    strategy's next item is accepted.
  - The request id is committed in the same transaction as the receipt and the spent nonce,
    so the refusal holds across a restart. With its database lost, the signer takes the
    request ids back from the items it had already handled, as it does the nonces.
  - A reprice, close or cancel has a request id of its own; one reusing its parent's is
    refused. Two strategies may use the same request id.
  - The same item id seen again is the replay case as before ("an earlier record has this
    id"). The Telegram digest does not show the request id.
- The tighter of the manifest's limits and the deploy rules applies. The
  deploy config may also set `rules.maxOpenContracts` and `rules.maxNotional` as ceilings.
- **Cumulative limits.** Before an open (or a reprice of one) is offered for approval, again
  at approval and again at the end of the hold, the signer adds up from its own rows what the
  strategy holds or may hold: for each open and its reprices, what they filled, less what
  closes of it filled, plus what the working one may still fill (an unplaced reprice takes
  over its parent's remainder). `max_open_contracts` caps the sum in contracts;
  `max_notional` caps the sum of contracts times the contract size in the coin, read from
  OKX's instrument definition (`ctVal` × `ctMult`, `GET /api/v5/public/instruments`) and
  never a constant. An instrument past the expiry in that same definition (`expTime`) no
  longer counts, so a short option that runs to expiry gives its room back without a close.
  When OKX does not give the contract terms, the item is refused. Rows are in the signer's
  database, so the sums survive a restart. The sums see only what went through the signer:
  a position changed outside it (a manual trade on OKX, a liquidation, an exercise settled
  early) is not in them, and they still count the contracts the signer saw filled.
- **Trade keys by slot.** A version 2 key request is accepted only for a trade slot of the
  manifest live here, naming that manifest's hash, in its subaccount; the key is stored
  under `subaccount/slot` and used only for that slot's orders. Until a slot holds a key the
  signer refuses that slot's items ("no trade key for slot …"), so the order a human follows
  is: approve the manifest, enter its keys, then orders. Before storing a key the signer asks
  OKX for its permissions and account, and refuses a key whose `uid` is not the manifest's
  `subaccount_uid` or is its main account. At start it asks again for every stored key; a key
  whose `uid` is no longer its strategy's (by the manifest last approved that names its
  `subaccount/slot`) is left without a venue, with the alert "trade key … not enabled: …",
  and its slot's items are refused until a new key is entered. The human need not wait
  between the steps:
  - a key request for a strategy whose enable is stored but not yet applied (in its hold, or
    behind another registration's) waits for it, instead of being refused as "no approved
    manifest here";
  - an item for a slot whose trade key was entered but is not settled yet (waiting, or in its
    hold) waits unchecked, like an item during its strategy's enable. The supervisor starts
    a strategy as soon as its read key is stored, so its first order can arrive while the
    trade key from the same request is still held; it is checked when the key is stored, and
    refused as above if the key is refused or undone.
- The Telegram confirmation of a version 2 enable shows the mode, the manifest's short
  code, for a hosted strategy the code bundle's short code, the trade slots and every limit.

## The key library: trade keys (`src/library.ts`)

The signer's share of the key library (`contracts/README.md`, "Key library"). A library key is
used for orders only once a passkey-signed binding puts it in a trade slot (below, "Key
bindings"). Key request version 2 and the keys it stored (`vault_keys`, `subaccount/slot`) are
not carried over; a slot once bound never uses its version 2 key again.

- **Requests.** A `library_key` add or remove (`contracts/schemas/library_key.schema.json`)
  is one `key_requests` row with `role = 'library'`, addressed to the signer; a remove has no
  envelope. The item store's route check takes each to the recipient its body names, the
  signer or the supervisor. Key intake (`keys.ts`) passes them over and `library.ts` decides
  them, one at a time, every tick. While the signer is halted, none is
  decided.
- **Checks, in order.** The record (`libraryKeyProblems`: schema, id, envelope hash and
  recipient), addressed to the signer, not expired, expiring at most 15 minutes ahead
  (`MAX_LIFETIME_MS`, as for a registration; the console gives 10), its id not used before
  (`vault_used`),
  the passkey over the id. For an add then: the
  envelope opens, the SHA-256 of its API key is the `key_id` (`openedKeyProblem`), and OKX
  (`GET /api/v5/account/config`, with the key) answers. The key is refused when it is a main
  account's key (`uid` empty or equal to `mainUid`), can withdraw, or cannot trade; and, with
  the signer's egress IPs configured, when it is bound to no IP or its bound IPs, as a set, are
  not exactly those, or, without them, when it is bound to any IP. A read-only key
  sealed to the signer is refused as one that cannot trade.
- **Definite OKX errors.** `OkxVenue.keyCheck` tells three answers apart: the key's account;
  an error code listed in `contracts/okx_key_errors.json` (quoted from OKX's API documentation,
  "Error Code > REST API > Public": the key unknown or deleted, frozen, for the other
  environment, its passphrase or secret wrong, its IP whitelist not admitting the signer, its
  account blocked or gone), which is a definite refusal with the reason given there; and no
  answer (no connection, a timeout, an HTTP 5xx, a rate limit, any other code). Codes that can
  be the signer's own fault (its clock, 50102 and 50112) or a venue-wide restriction are not
  listed. Which code OKX gives a key expired after long disuse is not documented; both 50111
  and 50119 are listed.
- **Egress IPs.** `SIGNER_EGRESS_IPS` (comma-separated; `egress_ips` in a config file) names
  the addresses the signer reaches OKX from. A value that is not an IP address stops the
  start. Binding a trade key to an IP is the human's choice (maintainer, 2026-12-12): while
  the value is not set, the signer takes only trade keys bound to no IP (one bound to some IP
  is refused: "the key is bound to an IP, but the signer's egress IPs are not configured"), the
  start says so on standard error, and the console shows such a key as 未绑 IP. Set it, and a key
  bound to no IP is refused at its next re-check. A trade key bound to no IP can be used from
  anywhere if it leaks, and OKX deletes one after 14 days without use (OKX API FAQ); the
  hourly re-check calls a private endpoint with it. Key request version 2 does not use it.
- **No hold.** A library add is not held in Telegram: it puts the key in no slot. The binding
  that does is held, like a key request.
- **Stored.** An add that passes is sealed with AES-256-GCM under `SIGNER_MASTER_KEY`, with
  `library/<key id>` as associated data, in the signer's own table `library_keys`, in one
  transaction with its request marked used. The same key added again replaces its sealed
  copy. A remove signed with the passkey takes the sealed key out of the row (the row stays,
  marked `removed`, with what OKX last said of the key). A remove of a key that fills a slot
  of an enabled strategy is refused ("bind the slot to another key or take the strategy off
  first"), and so is one while an order of that strategy is still at the venue; a remove of a
  key bound to a strategy that is off ends the binding with it (`boundKeyRefusal`).
- **Status.** Every outcome is a row of the item store's `library_status`
  (`contracts/schemas/library_status.schema.json`), one per key id: `stored`, `removed` or
  `refused` with its reason, OKX's labels (`uid`, main account or not, `perm`, bound IPs, the
  OKX key note, account type) when OKX answered, and the request it follows from. A reason
  names the check and nothing of the key or of what OKX reported. Only `item_signer` writes
  it; `item_console` reads it. A refused request never changes the row of a key that is
  stored, nor takes the key away. A request whose `key_id` is not a key id is not reported,
  only alerted.
- **Used up.** A request's id is used up once it is stored or removed, and once its passkey
  verified and it was refused anyway, except when OKX did not answer (an error code not in
  `okx_key_errors.json` included): the same request may then be entered again before it
  expires.
- **Restart.** At start the signer writes the status of every key in `library_keys` again
  from its own database, so a status write lost before a restart is made good.
- **Messages.** A stored or removed key is a Telegram message (`交易密钥 <code>`, the
  fingerprint, the UID and the OKX note, then 已加入密钥库 or 已从密钥库移除); a refusal is an
  alert, as a key request refused before its hold is.

## Key bindings: trade slots (`src/bindings.ts`)

A key binding (`contracts/schemas/key_binding.schema.json`) points slots of a strategy's
approved manifest at library keys. The console writes one `key_requests` row per slot it names,
`role` the slot, addressed to the holder of the slot's permission, with no envelope (the item
store's route check). The signer decides the rows of one binding together, for every trade
slot the body names. A row for a slot the approved manifest gives read permission is taken
away with an alert and decides nothing: it neither refuses nor uses up the binding. A row of a
binding already applied here (late, or delivered twice) is taken away with an alert, without a
`refused` receipt.

- **Checks, in order** (before the hold and again when it ends): each row is a well-formed
  binding (`keyBindingProblems`) with no envelope, for a slot the body names; not expired and
  expiring at most 15 minutes ahead; its id not used (`vault_used`); the passkey over the id;
  the strategy is live here and its approved manifest is the one the binding names
  (`bindingManifestProblem`); every row is a trade slot; each trade slot's key is in the
  library (not `removed`) and fills no other slot, of this strategy or another. While an order
  of a slot is at the venue (being sent, uncertain, working, canceling or stuck), the slot keeps
  the key it was last bound to, and a slot never bound is not bound at all: that an order
  placed with one key of a subaccount can be queried and canceled with another is not verified
  (design assumption 2), so a binding that would change the key is refused.
- **A dead key's orders.** The one exception: when OKX says the slot's old key cannot be used
  at all (an error code in `okx_key_errors.json`), that key cannot query or cancel its orders
  either, and a new binding of another key is accepted. The verdict is taken fresh: the hold
  starts only if the old key's last answer was such a code, and when the hold ends OKX is
  asked about the old key again. Only that code again lets the swap go on; an answer with the
  key's account refuses it (used up), no answer refuses it (not used up). Every re-check also
  asks again about each key held to query and cancel, and one OKX answers for is no longer
  taken for dead (its status reason says `OKX answers for it again`); it stays refused, and
  only a new binding puts it back in use. A revived key that OKX later refuses with such a code
  again is taken for dead again (the re-check records the new reason), so a swap is possible
  once more. This matters for 50110 and 50101, which describe
  the signer's side (its egress IP, demo or live) more than the key: they still end the
  binding, but allow a swap only while OKX still answers so. When the swap goes on, the old
  key is kept beside the new one (`VenueBook.setBeside`) and recorded on the new binding's row
  (`bindings.beside_key`), so a restart restores it. While it is there, a query the new key
  answers "no such order" (51603) or cannot answer is asked with the old key, and the order
  counts as absent only when both say so; otherwise the query counts as failed, never absent,
  so an order whose send was not answered (or was being sent at a restart) is not sent again.
  If the old key is no longer held after a restart, every such query counts as failed. Every
  cancel is sent with both keys. Once the slot has no order out the old key is dropped and the
  row's `beside_key` cleared. While a slot keeps an old key beside, another binding of a
  different key to the slot is refused (`still keeps key <fingerprint> for orders it placed`),
  and that key cannot be removed from the library. Its hold message adds
  `交易所上有 N 笔订单是用旧密钥 <fingerprint> 下的，将改用新密钥查询和撤销（OKX 是否允许尚未验证）`.
  Whether OKX lets the new key query and cancel them is not verified. If it does not, those
  orders stay counted at the venue (the slot keeps refusing another swap, removals stay
  refused) and are asked about every tick; after three queries in a row without an answer
  (`QUERY_FAILURES_TOLD`) a human is alerted once per order. They are never forgotten.
- **Hold.** A binding that passes is held like a key request: the Telegram message
  `绑定交易密钥 <short code>` shows the strategy, subaccount and UID, and for each slot the key's
  fingerprint, the UID and OKX note OKX reported, and which key it replaces (the version 2 key
  or another library key), with 撤销 and 立即生效. Each slot gets a `held` receipt naming the
  binding as `key_request`. Items for a slot with a binding not settled yet wait.
- **Applied.** After the hold every check runs again, then OKX is asked about each key: it
  must be a trade key of the manifest's `subaccount_uid`, not a main account's, never
  withdraw, bound to IPs as **Egress IPs** above says. All slots or none: one refusal refuses the
  binding. Then, in one transaction, an `applied` receipt per slot (`trade key <fingerprint>
  bound to <slot>`), the bindings (the signer's own table `bindings`, one row per strategy and
  slot, a key in at most one slot in force), the keys' entries and the used mark; only then do
  the slots' orders go out with the library keys. A passkey-verified binding refused later is
  used up, except when OKX did not answer.
- **Version 2 keys.** A slot once bound (a row in `bindings`, in force or ended) never uses its
  version 2 key again: the binding replaces it in use, a restart does not load it, and a key
  request version 2 for the slot is refused ("bind a library key to it instead"). An ended
  binding leaves the slot without a key: its orders are refused until a new binding. Version 2
  keys are kept, not deleted.
- **Ends.** A binding ends, with an `undone` receipt naming it and the slot and a detail that
  starts with `unbound`, when its key is removed, when the approved manifest no longer has the
  slot as a trade slot (once no order of the slot is at the venue), or when a re-check finds
  the venue no longer allows the key. Its slot then places nothing, and Telegram says
  `密钥槽 <strategy>/<slot> 已解除绑定`.
- **Cancel and query only.** An ended binding's key is not dropped while its slot has an order
  at the venue or possibly there: it places nothing more (an open or a reprice for the slot is
  refused, `VenueBook.restrict`), but the strategy's cancels, a take-off and a halt's cancels
  still go out with it, and its orders are still queried. Once the slot has no order left the
  key is dropped (alert: `no order of it is at the venue any more; it is out of use`). Such a
  key cannot be removed from the library meanwhile.
- **Renamed subaccount.** A new manifest version may keep the uid and rename the subaccount.
  The signer remembers the name each bound key was put in use under; at the next tick the key
  moves to the new name, and the old name keeps it only to query and cancel what is out there.
  Only a key in use for placing moves; a key held only to query and cancel never becomes one
  by a rename, and a key in use is not put over a held key of another binding whose slot still
  has orders (that is refused with an alert). The old name is kept in memory only: after a
  restart its orders have no key, so the signer neither queries nor cancels them; they stay
  counted at the venue and alert after three unanswered queries, and a human cancels them on
  OKX.
- **Applied, then late.** Every binding applied is recorded by id (`applied_bindings`, insert
  only). A late or repeated row of one, also after a newer binding replaced it, is taken away
  with an alert and no receipt.
- **Re-check.** Every `stored` library key is asked about once an hour (`recheckMs`; the first
  tick after a start asks at once). A key OKX answers with an error code of
  `okx_key_errors.json` (revoked at OKX, say), or that can withdraw, is a main account's,
  cannot trade, is not bound to IPs as **Egress IPs** above says, whose `uid` changed since it was added,
  or (bound) is not of its slot's `subaccount_uid`, becomes `venue_refused`: at once its
  binding ends, its status says so, an alert goes out and its slot places nothing more (it
  keeps cancelling and querying, above). It is used again only through a new passkey-signed
  binding (or a new add). A venue that does not answer changes nothing but the status's check
  time and reason ("OKX did not answer the last re-check"), alerting once; the key stays in
  use.
- **Restart.** Bindings are read from the signer's own database before key intake starts. Each
  binding in force is put in use only once OKX answers that the key still fits its slot (as
  version 2 keys are since PR #65). Since the signer's orders are not loaded yet, a key that
  does not fit, a key OKX did not answer about, and the key of an ended binding are held to
  cancel and query only until the first tick knows whether their slot has an order out. A
  definite refusal is recorded at the first tick (`undone` receipt, `venue_refused`). A key OKX
  did not answer about is asked again after 30 seconds (`START_RETRY_MS`), then twice as long
  each time up to the re-check interval, and put in use once OKX answers that it fits.

## One signature closes (#72)

`src/close-request.ts`. The console appends a close request to `close_requests`
(`contracts/schemas/close_request.schema.json`): the strategy, the positions the
human saw, a nonce and an expiry, signed once with the passkey. The console may
only append; the signer and the supervisor only read, and the table is
append-only.

The signer reads each new row and refuses it, with the reason in Telegram, when:
the body breaks the contract; it has expired or expires more than 15 minutes
ahead; another request for the strategy is in its hold or in effect; the signer
is halted or tighten-only, or the strategy is not live; the positions do not
match the signer's own books (filled opens less filled closes, netted per
instrument, instruments past their expiry left out); or the passkey does not
verify against the request's id. Otherwise it holds the request like an order
(undo, or apply now), and each id acts once.

An undo needs no signature and is recorded in `request_undos`, one row per
request: the console's undo button appends one (`item_console`), and so does the
Telegram undo button here (`item_signer`). The signer drops a held request when
it sees its row, and so does the supervisor, which holds the same request on its
own clock. An undo that arrives after the hold ended changes nothing.

What became of each request is appended to `request_outcomes`, one row per
request for each of the signer and the supervisor: `applied`, `refused` with
the reason, `undone` or `expired`. The console reads it to show the human the
outcome under the run page's buttons. It is display only: nothing reads it to
decide anything, and a row that cannot be written is alerted and changes
nothing. A trigger lets `item_signer` write only the signer's rows and
`item_supervisor` only the supervisor's.

Once released, the request is in effect until the strategy is flat in the books,
stops being live or changes its live version, or one hour has passed, whichever
comes first. While it is, the strategy's opens are refused, and a `close`, or a
`reprice` of such a close, that names the request in `close_request` goes to the
venue without its own approval or hold. Telegram says it went under the request;
there is nothing to approve. The signer lets one through only when:

- it is not tighten-only, and the item has not expired;
- the item's whole chain is a close naming the request;
- it trades against the side the books hold;
- the unfilled closes on that instrument stay within the books; and
- they stay within the position the venue reports for the item's account
  (`GET /api/v5/account/positions`), on the same side. The books are the
  signer's own record: a position closed by hand at OKX, liquidated or settled
  would otherwise be closed again, which opens it the other way. A smaller
  position is alerted; an unanswered query waits. Between that read and the
  order reaching the venue there is a moment the signer cannot close: a position
  closed by hand at OKX in that instant is not seen, and the price band is what
  bounds the cost of such an order.

Every other check still applies. Anything that may not go waits for an approval
of its own, and the human then gets the usual digest. The signer sends no
`reduceOnly`: it was not confirmed in OKX's documentation that it applies to
options in this account mode, so the venue check above does that job.

The effect lives in the signer's memory only: a restart ends it, and closes then
wait for approval again. A request in its hold at a restart is held again in full.

## Tunables: a human's limits below the manifest (#72)

`src/limits.ts`. The approved manifest's numeric limits (`max_size`, `price_band`,
`max_orders_per_day`, `max_open_contracts`, `max_notional`) are the caps. A
human may set one of them lower for the live version, or back up to the cap,
with a limit change (`contracts/schemas/limit_change.schema.json`): the
strategy, the hash of the manifest it changes, the limit, the new value (a
decimal of the limit's own type, a whole number for `max_orders_per_day`, never
negative), a nonce and an expiry. The console appends it to `limit_changes`,
which only the console appends to and only the signer reads; the database
checks the limit's name and the value's form as well.

- **Lower.** A change that sets the value at or below the one in force needs no
  signature and applies at once, whenever it is read: tightening only reduces
  risk. It applies while the signer is tighten-only too.
- **Raise.** Anything that would leave the value higher than the one in force is
  a raise, whatever the row says: an unsigned row above it is refused ("a raise
  needs the passkey"), and undoing a lowering, or deleting its row, raises
  nothing, since a lowering is never held and the signer keeps the value in its
  own database. Only a passkey-signed change raises: the signer verifies the
  passkey over its id, refuses it above the cap, when it expired or expires more
  than 15 minutes ahead, or while the signer is halted or tighten-only, then
  holds it like every other passkey-approved act (undo in the console through
  `request_undos`, or in Telegram; apply now in Telegram). At the end of the hold
  it checks the version and the cap again and applies it. Each signed id acts
  once. While the signer is halted a raise is refused and a lowering still
  applies.
- **The later change stands.** A change of the same limit applied while a raise
  is in its hold comes after it, so the raise is refused at once ("changed
  during the hold"); a restart reads both again in order and ends the same way.
  At the end of the hold the signer also refuses the raise if the value in force
  is no longer the one it was held from.
- **Never above the manifest.** Where orders are checked, the value in force is
  the lower of the tuned value and the manifest's, so a tuned value above the
  cap, however it got into `tuned_limits`, can only tighten.
- **New positions only.** The value in force binds opens and reprices of opens:
  their size and price band, the orders-per-day cap, and the contracts and
  notional open. A close, a reprice of a close and a cancel are checked against
  the manifest's own values, so a lowered limit never stops a reducing order. A
  reprice of a working open is checked like an open: after `price_band` is
  lowered, a reprice outside the new band is refused and the open stays at its
  old price until it is repriced within the band, fills or is cancelled.
- **One version.** A change names the manifest hash of the live version; one for
  another version is refused, at arrival and at the end of a raise's hold. The
  signer keeps the values in its own database (`tuned_limits`), each with the
  hash it belongs to, and drops a strategy's values when a new enable or a
  disable is applied: a new live version starts from its manifest's values, even
  one that carries the same manifest again.
- **Order and restarts.** Changes are read in order from a position kept in the
  signer's database (`meta.limit_pos`). A raise still in its hold keeps the
  position before it, so after a restart it is held again in full, and the
  changes after it are read again; a lowering read again sets the same value.
- **Lost records.** When the signer's database is lost the position starts again
  from the first change: the lowerings apply again, and the raises are refused
  while the signer is tighten-only (or passed over once expired), so an applied
  raise is never applied again from the item store. A lowering that only a raise
  had passed before is then refused as a raise: the value comes back lower than
  it was, never higher.
- **What the console shows.** The signer reports, for every strategy live by a
  manifest, each limit's value in force, the hash of its version, and who set it
  (`manifest`, `console` for an unsigned lowering, `passkey`) and when, in the
  item store's `limits_in_force`, at start and after every change. The console
  only reads it and never works the value out itself. What became of each change
  goes to `request_outcomes`, as for close requests.

## When its database or the item store is unreachable

- `src/runner.ts` keeps the signer process alive. If opening the signer or a tick fails
  (its own database or the item store does not answer), it alerts once ("signer paused,
  placing nothing until it can reach its data: …"), places nothing, and tries again with
  a fresh signer after 2 s, doubling up to 60 s. When both answer again it alerts once
  ("signer resumed: …") and starts as after a restart: the chain is checked, held items
  are held in full again, and the venue is asked before anything is placed twice.
