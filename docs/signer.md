# The signing machine: what it does

One line per behaviour, kept current with the code in `apps/signer` (#39). The human steps
are in `v2-setup.md`.

In short (#77): the signer verifies every signature, says in one Telegram sentence what it
received, waits for the human's passkey approval of every order, and carries it out. It keeps
the OKX checks of each trade key, one strategy per subaccount, HALTED and tighten-only, and one
floor: a close never trades more than the position the venue holds. A strategy's limits are
the engine's risk gate's, not the signer's.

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
- Trade keys are stored in the key library: AES-256-GCM under `SIGNER_MASTER_KEY`, with
  `library/<key id>` as associated data. The master key never enters the database, and no
  plaintext key is written, logged or sent as a query parameter.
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
  whatever later check refuses it (wrong environment, expired, unknown or unapproved parent,
  tighten-only, the venue floor). The strategy's next item, with the next nonce, is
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

## A close never passes the venue's position (#77 item 11)

- The signer keeps no books of what a strategy opened, and a close names no parent: the
  strategy decides what it closes from its own storage.
- One floor stays, from the venue's own figure (`GET /api/v5/account/positions` with the
  strategy's trade key), checked when the item arrives, at approval and at the end of the
  hold: a `close`, or a reprice of one, must trade against the position held in its
  instrument (a buy reduces a short, a sell a long), and what it and the strategy's other
  approved or working closes on that instrument may still fill must not pass that position.
  Otherwise it is refused ("a close must reduce a position: …", "closes of N would pass the M
  the venue holds in …"). A venue that does not answer refuses it too ("the venue did not say
  its position in …"); the strategy may send it again.
- Whatever happened at the venue (a close by hand, a liquidation, a position the strategy took
  over from before) the floor holds. Between the last read and the order reaching the venue
  there is a moment the signer cannot close: a position closed by hand at OKX in that instant
  is not seen. The signer sends no `reduceOnly`: it was not confirmed in OKX's documentation
  that it applies to options in this account mode, so the venue check does that job.
- A cancel is not checked; an open is not checked against the floor.

## Telegram, the hold, undo and place now (#39 B7)

- The signer has its own bot (`SIGNER_TELEGRAM_TOKEN`, `SIGNER_TELEGRAM_CHAT_ID`,
  `SIGNER_TELEGRAM_USER_ID`). Without the token or chat id it runs as before and says so
  once at start; without the user id no tap counts.
- Every text a human reads is in `apps/signer/src/zh.ts`, in Chinese. The first line of
  every item message is the nonce and the short code, e.g. `#128 7Hq3vKxP`. The short code
  is the item id's 32 bytes in Base58 (Bitcoin alphabet), first 8 characters
  (`src/shortcode.ts`, shared vectors in `contracts/vectors/short_code.json`).
- What is sent: the digest when an item starts waiting, one sentence built from the checked
  body, e.g. `SmaStrike-001 卖出 BTC-USD-261225-100000-C 3 张，价格 0.0215（实盘 · #128 7Hq3vKxP ·
  待批准）`, then, when `CONSOLE_URL` (the console's public address) is set, a line
  `在控制台批准：<CONSOLE_URL>/approve/<item id>` linking to the page where the human approves
  it with the passkey (never for a cancel or a refused item, never again after a restart); one line when an item is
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

## Registrations are held too (#39 B8)

- A registration (enable or disable) arrives already passkey-signed, so there is no waiting
  for approval: once verified, the signer sends one sentence saying what it is (for an
  enable: the strategy, demo or live, the manifest's short code, for a hosted strategy the
  code bundle's short code, the trade key's fingerprint, the subaccount uid and the request's
  short code; never key material) with the buttons **撤销** (undo) and **立即生效** (apply
  now), and applies nothing for `approval_hold_seconds`.
- During the hold of an enable, that strategy's new items wait unchecked: no receipt, no
  digest, no other strategy delayed. When the enable applies they are checked and their
  digests sent; when it is undone they are refused as unregistered. A strategy being disabled
  stays registered with its orders working.
- When the hold ends or apply now is tapped, it is applied: the registry entry and its trade
  key in use (a disable cancels the strategy's working orders and leaves its key only to
  query and cancel). A registration that has expired by then is refused.
- Undo drops it for good: a registration is passed over by the signer's cursor (registration
  ids are unique in the item store), and the message is edited to say so.
- Registrations apply in order: while one is held, the ones after it wait. Held requests are
  kept in memory only; the cursor stays before the registration, so a restart verifies it
  again and holds it in full.
- A request that fails verification is an alert.

## Earlier versions are retired (#40 D10, #77)

- A registration of version 1 or 2, a key request of any version, or an item of version 1 or
  2 is refused: an alert for a registration or key request, a `rejected` receipt for an item.
  Such an item is refused before its nonce is checked, so it spends nothing.
- A strategy enabled before version 3 stays in the signer's `registry` as legacy: it has no
  trade key here, its item key is cleared, and every item it sends is refused. The human
  enables it again with a version 3 registration, naming its two keys.

## Strategies registered by a manifest (epic #40 S1, S2; #77)

- A version 3 registration (`contracts/schemas/registration.v3.schema.json`) carries the
  strategy's whole manifest and what the human chose: demo or live, the trade and read-only
  keys from the library, and the subaccount uid both belong to. The signer checks the schema
  and the rules a schema cannot express, computes the manifest's hash itself, verifies the
  passkey over the registration's id, and only then holds it like any registration. It keeps
  the manifest, the item key, the environment, the trade key's id and the uid in its
  `registry` table. A disable must name the live manifest's hash.
- **One subaccount, one strategy.** An enable is refused when another enabled strategy trades
  on its uid ("subaccount uid … belongs to …"): each would see the other's positions as its
  own.
- **The trade key.** Before the hold, and again when it ends, the enable's trade key must be in
  the library (`stored`), a key of the enable's environment and of its uid, and serve no other
  enabled strategy, and OKX, asked again, must still allow it (below, "The key library").
  While orders the strategy placed with its last trade key are still at the venue, a new
  enable keeps that key. After the hold the key places the strategy's orders, and only its.
- Items of such a strategy are version 3 (`item.v3`); every order but a cancel waits for the
  human's passkey approval, then the hold.
- **One item per request (#40 D11).** An item carries its strategy's `request_id`.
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

## The key library: trade keys (`src/library.ts`, `src/trade-keys.ts`)

The signer's share of the key library (`contracts/README.md`, "Key library"). A library key
places orders only once a passkey-signed enable names it as a strategy's trade key, and then
for that strategy alone. Keys of the retired key requests are gone.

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
  hourly re-check calls a private endpoint with it.
- **No hold.** A library add is not held in Telegram: it puts the key to no use. The enable
  that does is held.
- **Stored.** An add that passes is sealed with AES-256-GCM under `SIGNER_MASTER_KEY`, with
  `library/<key id>` as associated data, in the signer's own table `library_keys`, in one
  transaction with its request marked used. The same key added again replaces its sealed
  copy. A remove signed with the passkey takes the sealed key out of the row (the row stays,
  marked `removed`, with what OKX last said of the key). A remove of the trade key of an
  enabled strategy is refused ("take it off first"), and so is one of a strategy taken off
  while orders it placed with the key are still at the venue.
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
- **Messages.** A stored or removed key is one Telegram sentence (`交易密钥 <fingerprint>`, the
  request's short code, the UID and the OKX note, then 已加入密钥库 or 已从密钥库移除); a refusal
  is an alert.
- **Re-check.** Every `stored` library key is asked about once an hour (`recheckMs`; the first
  tick after a start asks at once). A key OKX answers with an error code of
  `okx_key_errors.json` (revoked at OKX, say), or that can withdraw, is a main account's,
  cannot trade, is not bound to IPs as **Egress IPs** above says, or is not of the uid of the
  strategy it serves, becomes `venue_refused`: its status says so, an alert goes out and its
  strategy places nothing more with it; it still queries and cancels what it placed. It is
  used again only through a new add. A venue that does not answer changes nothing but the
  status's check time and reason ("OKX did not answer the last re-check"), alerting once; the
  key stays in use.
- **Restart.** At start each strategy's trade key is put in use from the signer's own
  database before its orders are resumed: an enabled strategy's to place, a taken-off one's to
  query and cancel only. A key not `stored` places nothing.

## When its database or the item store is unreachable

- `src/runner.ts` keeps the signer process alive. If opening the signer or a tick fails
  (its own database or the item store does not answer), it alerts once ("signer paused,
  placing nothing until it can reach its data: …"), places nothing, and tries again with
  a fresh signer after 2 s, doubling up to 60 s. When both answer again it alerts once
  ("signer resumed: …") and starts as after a restart: the chain is checked, held items
  are held in full again, and the venue is asked before anything is placed twice.
