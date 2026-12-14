# Contracts

What the engine, the signing machine and the approval page exchange through the item
store. All three must agree byte for byte.

- `schemas/`: JSON Schema (2020-12) for items and receipts. Prices and sizes are decimal
  strings with no trailing zeros; timestamps are UTC to the second.
- Encoding: RFC 8785 (JCS), then SHA-256. The hash is the record's id. Python uses
  `rfc8785`, TypeScript uses `canonicalize`.
- Signatures: Ed25519 over the 32 raw bytes of the id, base64url without padding.
  `clOrdId` is the first 32 hex digits of an item's id.
- `vectors/vectors.json`: shared test cases (version 3 items and receipts), signed with
  the RFC 8032 test key. Rebuild with `uv run python scripts/make_contract_vectors.py` in
  `apps/engine` after a schema change and review the diff. Every implementation's tests
  reproduce each case.
- `vectors/short_code.json`: item id to short code (Base58, Bitcoin alphabet, first 8
  characters), shown by the signer's Telegram digest and the console's approval page. Both
  reproduce every case.

- `strategy_lifecycle.json`: what runs of a strategy, the one state machine that starts and
  stops its processes. Each state has its one Chinese label and what entering it does; each
  transition names its event, and every way into `starting` is guarded by `runs`. The
  supervisor is this machine (`arb/supervisor/lifecycle.py`): no other code path starts or
  stops a strategy's processes. It stores the current state in `strategy_lifecycle` and appends
  every transition with its event, detail and time to `strategy_transitions` (main database);
  the console and MCP read what it stored (`apps/web/src/lib/lifecycle.ts`) and derive nothing.
  An event the contract does not list for the current state changes nothing.

- `approval_states.json`: how a human's approval of a strategy version or an order went,
  each state with its one Chinese label, its section on the approvals list, the transitions
  between states and the rules. It says nothing of what runs or trades after: that is the
  lifecycle's. A version waiting for approval, the signer's hold, an undone or refused
  approval are this machine's; the lifecycle only sees whether `runs` holds. The console
  derives it in `apps/web/src/lib/approval-state.ts`; `vectors/approval_state.json` holds the
  cases it reproduces.

- `receipt_statuses.json`: what each status a signer receipt carries means, with its one Chinese
  label and whether the console marks it as a refusal; for an order status, whether it is final,
  at the venue, or never placed. The signer's order machine ends only in the final ones
  (`apps/signer/test/order.test.ts`), the engine's and the strategy process's groupings are
  checked against it (`apps/engine/tests/test_receipt_statuses.py`), and the console names
  every receipt through `apps/web/src/lib/receipt-status.ts`.

- `signer_states.json`: the signing machine's state (normal, tighten-only, halted), each with
  its one Chinese label, the two facts it is derived from, the transitions and who may make them.
  The signer derives and publishes it with `signerState` (`apps/signer/src/contracts.ts`); the
  console shows it by the contract's labels (`apps/web/src/lib/health.ts`).

- `request_outcomes.json`: how a passkey-signed request a holder held ended (applied, undone,
  expired or refused), exactly once. The supervisor's holds (`arb/supervisor/held.py`) end
  through one path that marks it used, tells the human and records the outcome; the console
  names each outcome (`apps/web/src/lib/requests.ts`); both are tested against this file.

The approval a human signs with a passkey (P-256, WebAuthn) is a separate record, not yet
defined here.

## Strategies: manifests, enables, orders

A strategy is described by its manifest and decides everything else by itself: it keeps its
own orders and positions in its own storage. What a human decides about it is signed with a
passkey where it is decided: demo or live and its two keys when enabling, each press of one of
its commands (`command_request`), every order at the signer. The platform sets no limits.

Earlier versions are retired: manifest version 1 (subaccount, key slots, limits, hosts, risk
file, `previous`), registrations version 1 and 2, key requests, key bindings and items
version 1 and 2 (which named a subaccount and a key slot). Their schemas and vectors are gone
and every reader refuses them. A strategy registered with a retired manifest stops and is
listed as legacy (旧版); its agent submits a manifest in the current format to use it again.
The item store keeps the old items and receipts: the receipt chain covers them.

- `schemas/manifest.schema.json`: the strategy's name (`id`), `title`, `description` and,
  for a strategy whose code runs on the service, `code`: `code.hash` names a code bundle and
  `code.entry` the `module:Class` inside it. Its hash (RFC 8785, then SHA-256) is what a human
  approves. A manifest with code is **hosted**: the engine loads exactly that bundle, and the
  settings the strategy reads are files of the bundle. One without is **remote**: the agent's
  logic runs on its own machine and its orders arrive as order requests over MCP. Editing a
  manifest makes a new one with a new hash; the approved one stays in force until the new one
  is enabled.
- `schemas/code_bundle.schema.json`: a hosted strategy's files, relative path to UTF-8 text.
  Its hash is the manifest's `code.hash`.
- `schemas/registration.v3.schema.json`: an **enable** carries the whole manifest, so the
  signer and the supervisor each compute its hash instead of trusting clear fields, and what
  the human chose: `env` (demo or live), `keys` (the library ids of one trade and one
  read-only key) and `subaccount_uid`, the venue uid both keys belong to. The subaccount a
  strategy trades on is the one its keys belong to. A **disable** names the manifest hash it
  takes off.
- `schemas/item.v3.schema.json`: an order answering one request (`request_id`, below),
  placed with the strategy's trade key. A close names no parent: it may close any position
  the strategy holds.
- `schemas/order_request.schema.json`: what a remote strategy sends over MCP. Not signed and
  without a nonce: the engine's host for the strategy turns it into an `OrderIntent` for its
  `OrderRouter`, and the item is made and signed on the service. It is only the wire format
  an agent sends: nothing stores it. Its `request_id` goes into the item; a reprice's or a
  cancel's `parent` is the `request_id` of an earlier open or close.
- `schemas/panel.schema.json`: what a strategy declares for its run page (#86), channel-neutral
  in Telegram's shape: the platform's default commands, then its own, each a command with a
  description and an inline keyboard of buttons (text, callback data), the one in force named
  by `current`; and a few status lines, a time in UTC or a text. `$defs/reply` is a strategy's
  answer to a press: text, or new buttons.
- `schemas/command_request.schema.json`: a human's passkey-signed press of one command, with
  the button's callback data. The supervisor holds it with undo, then hands it to the strategy;
  the platform judges no command. `pause_request` and `limit_change` are retired; their rows
  stay in the item store as history.

### One order, one request id

There is one record of an order, the item, and its states are the signer's receipts (epic
#40, decision D11).

- `request_id` is the id of the request an item answers: 8 to 64 of `A-Za-z0-9_-`, chosen by
  whoever asks for the order (a remote strategy's agent in its order request, a hosted or
  built-in strategy itself). It is inside the body, so the item's id covers it and the
  strategy's item key signs it.
- It is **unique per strategy**. The item store refuses a second item with the same strategy
  and `request_id` (a unique index), and the signer refuses one itself from its own state,
  with a `rejected` receipt whose detail says the request id was used before. Two strategies
  may use the same `request_id`. This is what keeps a request from being placed twice: a
  retry after a crash finds the item, or finds none and makes it.
- A reprice, close or cancel is a request of its own and carries **its own** `request_id`.
  A reprice's or a cancel's `parent` is the id of the item it changes.
- An order's outcome is read from the item and its receipts, found by strategy and
  `request_id`.

### Decisions about registrations

The signer writes a receipt for each decision it takes on a registration (epic #47, decision
D13), in the same chain, signed the same way, in the same transaction as its own change of
state:

- `held`, with `hold_ends`, when the hold starts; written again when a restart starts it again;
- `applied`, `undone`, or `refused` with the reason in `detail`.

A decision names its `strategy` and the `registration` id; never an `item`, and nothing of a
key. Receipts naming a `key_request` and a `slot` were written by the retired key requests and
bindings and stay in the chain. The engine verifies these receipts in the chain and otherwise
ignores them. The supervisor reads the decision on the enable it applied for `runs`, the guard
into the lifecycle's `starting`; the console reads them for the approval's course.

Who reads which part of an enable:

| Part | Signer | Supervisor and engine | Console |
|---|---|---|---|
| manifest hash | verifies the passkey over the registration carrying it | starts a strategy only at the approved hash | recomputes it in the browser before signing |
| `env`, `subaccount_uid` | places on that environment; the trade key must be of that uid | runs on that environment; the read key must be of that uid | shows them |
| `keys.trade` | places the strategy's orders with it | ignores it | shows its fingerprint |
| `keys.read`, `code` | ignores them | hands the read key to the strategy's process, loads the code | shows them, and the code |

Rules a schema cannot express, run by every reader in code (`arb.items.contracts`,
`apps/signer/src/contracts.ts`): a code bundle's files total at most 1 MiB in UTF-8; a
registration's id is its body's hash and an enable's `strategy` is its manifest's `id`.

Rules about what a reader already holds, run by the signer and the supervisor:

- **disable**: its `manifest_hash` must be the hash of the manifest approved and live.
- **one account, one strategy**: an enable is refused when another enabled strategy trades on
  its `subaccount_uid`: each would see the other's positions as its own. This is
  `subaccount_uid_problem` (`arb.items.contracts`) and `subaccountUidProblem`
  (`apps/signer/src/contracts.ts`), given the uid of each strategy enabled now.
- **keys**: each key must be in its holder's library, `stored`, of the enable's `env`, of its
  `subaccount_uid`, and serve no other enabled strategy; OKX is asked about it again before
  the enable is held (below).

Vectors: `vectors/manifest.json`, `code_bundle.json`, `registration.v3.json`, `item.v3.json`,
`order_request.json`, `resume.json`, `command_request.json` and `panel.json` (from
`uv run python scripts/make_manifest_vectors.py` in `apps/engine`, then
`pnpm exec vp fmt contracts` from the root so the diff shows only what changed). Each file
lists valid cases with their hashes and invalid cases, each marked with what refuses it: the
schema, or the rules above (`"by": "code"`). `registration.v3.json` also lists `held` cases
(`"by": "held"`): a registration, the uids a reader holds, and the `problem` the uid rule
answers (null when it accepts).

## Key library

A human adds keys to one library with the passkey; a key serves no strategy until an enable
names it. On screen the library is grouped by account: the venue's `uid` for each key, as its
holder reported it.

- `schemas/library_key.schema.json`: an **add** or a **remove**, signed with a passkey over its
  id. Its `key_id` is the SHA-256 of its API key string (lower-case hex; the first 12 digits
  are the fingerprint both holders show).
  - **add**: the human chooses trade or read-only, and that choice is the `recipient`: a
    trade key is sealed to the signer, a read-only key to the supervisor, never one key to
    both. The envelope (`key-intake/v1`) is sealed in the browser; the body names its hash.
  - **remove**: names the key and its holder; no envelope.
- `schemas/library_status.schema.json`: what a holder reports about a key it was sent, after
  an add or remove, at start and on each re-check: its state (`stored`, `refused`,
  `venue_refused`, `removed`) and reason, the venue's labels (`uid`, main account or not,
  permissions, bound IPs, the OKX key note, account type, environment), and the enabled
  strategy it serves (`bound`). Labels are reported by the holder from the venue (OKX
  `GET /api/v5/account/config`), never typed. Written only by the holder; the console reads it.
  Not signed: shown, never trusted.

Delivery: one `key_requests` row in the item store, `recipient` the holder the add or remove
names, with the body, the assertion and (for an add) the envelope.

Rules each reader runs in code (`arb.items.contracts`, `apps/signer/src/contracts.ts`):

- every record's id is its body's hash (`library_key_problems`);
- an add's envelope hash is the one its body names, and the envelope is sealed to the body's
  `recipient`;
- once open, the SHA-256 of the envelope's API key is the add's `key_id`
  (`opened_key_problem`).

Rules about what a holder holds or what the venue answers, run by the signer and the
supervisor (each with its own refusals and alerts):

- the passkey verifies over the id, the request is not expired, it expires at most 15 minutes
  ahead (the console gives 10; the same cap as registrations and resumes, so a signed record
  the console held back is not acted on much later), and its id was never used. Once the
  passkey has verified, any refusal uses the request up, except one because the venue did not
  answer;
- an add is refused unless the venue answers for the key, its `uid` is not empty and is not
  its `mainUid` (no main account's key enters the library), and it cannot withdraw. The signer
  also requires `trade` and that the key's bound IPs are exactly the signer's configured
  egress IPs, or, while none is configured, that it is bound to no IP; the supervisor requires
  `read_only` and no `trade`. A refusal is a `refused` status with its reason, which names the
  check and nothing of the key;
- the venue "answers" with the key's account, or with one of the error codes in
  `okx_key_errors.json` (quoted from OKX's API documentation: the key is unknown, deleted,
  frozen, its passphrase or secret wrong, its IP whitelist does not admit the holder, its
  account blocked or gone), which is a definite refusal with the reason given there. No
  connection, a timeout, an HTTP 5xx, a rate limit or any other code is no answer. Both
  holders read the same file;
- a remove is refused while the key serves an enabled strategy (and, at the signer, while
  orders it placed are still at the venue). The human first takes the strategy off, or enables
  it again with another key. Revoking the key at the venue stays the emergency path: the next
  re-check gets one of the codes above and marks it `venue_refused`;
- an enable is refused at a holder unless its key there is `stored`, of the enable's `env` and
  `subaccount_uid`, and serves no other enabled strategy, and the venue, asked again, still
  allows it with the add's checks and that uid. At the signer a strategy whose orders placed
  with its last trade key are still at the venue keeps that key until they are done;
- a re-check (each holder, once an hour and at start) that finds a definite refusal (a code
  above, the add's checks, or another `uid` than the strategy it serves trades on) marks the
  key `venue_refused` and takes it out of use; only a new add, signed with a passkey, puts it
  back. At the signer a refused trade key places nothing more but still queries and cancels
  what it placed. A venue that does not answer changes only `checked_at` and `reason`, and the
  key stays in use.

The supervisor (`apps/engine/src/arb/supervisor/library.py`) takes a `library_key` record
addressed to `supervisor` from the item store's `key_requests`. It keeps its keys and their
status in the main database: `library_keys` holds each key sealed under its master key with
the key id bound in, which only `arb_supervisor` reaches; `library_status` holds the status
rows, which `arb_console` may only read. A record that does not match the contract or is
addressed to the signer is refused with an alert and no status row. A strategy's process is
handed only the read-only key its enable names (`strategies.read_key`).

Vectors: `vectors/library_key.json` (with the test keys that open its envelopes, the key ids
of its test API keys, and `opened` cases a recipient refuses once it has opened the
envelope) and `library_status.json`, from `node scripts/make-library-vectors.ts` in
`apps/signer` after `make_manifest_vectors.py`, then `pnpm exec vp fmt contracts` from the
root.

## Templates

`templates/` holds the strategy templates the release ships: the name, title and description
a new strategy starts from, and a hosted code bundle that is all of the strategy's code (it
imports nothing of the service but the platform interface `sunshine`), its entry, and the
settings it reads (`settings.json`, a file of the bundle). The console offers them to a human
("从模板新建"); the engine's tests run each. A template's files are kept as source under
`apps/engine/templates/<id>/` and written here by `apps/engine/scripts/make_templates.py`.
Nothing writes them at runtime: a new template is a reviewed change to this directory.
