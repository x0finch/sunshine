# Contracts

What the engine, the signing machine and the approval page exchange through the item
store. All three must agree byte for byte.

- `schemas/`: JSON Schema (2020-12) for items and receipts. Prices and sizes are decimal
  strings with no trailing zeros; timestamps are UTC to the second.
- Encoding: RFC 8785 (JCS), then SHA-256. The hash is the record's id. Python uses
  `rfc8785`, TypeScript uses `canonicalize`.
- Signatures: Ed25519 over the 32 raw bytes of the id, base64url without padding.
  `clOrdId` is the first 32 hex digits of an item's id.
- `vectors/vectors.json`: shared test cases (version 2 items and receipts), signed with
  the RFC 8032 test key. Rebuild with `uv run python scripts/make_contract_vectors.py` in
  `apps/engine` after a schema change and review the diff. Every implementation's tests
  reproduce each case.
- `vectors/short_code.json`: item id to short code (Base58, Bitcoin alphabet, first 8
  characters), shown by the signer's Telegram digest and the console's approval page. Both
  reproduce every case.

- `strategy_states.json`: a strategy's states, each with its one Chinese label, the facts
  they are derived from (all already in the main database and the item store; nothing
  stores a state) and the rules. The console derives them in TypeScript
  (`apps/web/src/lib/strategy-state.ts`), the supervisor in Python
  (`arb/supervisor/state.py`); `vectors/strategy_state.json` holds the cases both reproduce.

The approval a human signs with a passkey (P-256, WebAuthn) is a separate record, not yet
defined here.

## Version 2: manifests, hosted and remote strategies

Version 1 (registrations with a subaccount and a config hash, key requests keyed by `trade`
and `read`, items without a slot) is retired: its schemas and vectors are gone, and the
signer, the process manager and the control API refuse a version 1 record. The engine still
reads version 1 items the item store already holds, to explain the positions they opened.
Receipts, envelopes and manifests have one version.

- `schemas/manifest.schema.json`: one strategy's description, and what a human approves with
  a passkey: its hash (RFC 8785, then SHA-256). It names the strategy (`id`), its one
  `subaccount`, its `mode`, the `risk` file in the release whose caps bound its gate, its key
  slots, its limits, the outbound `hosts` of its process, and `previous`, the hash of the
  manifest it replaces (null for the first). Editing a manifest makes a new one with a new
  hash; the approved one stays in force until the new one is approved.
  - **hosted**: the agent's code runs on the service. `code.hash` names a code bundle,
    `code.entry` the `module:Class` inside it, `settings_hash` the settings object the
    strategy receives as its configuration. Nothing is deployed: the engine loads exactly
    that bundle.
  - **remote**: no code and no settings. The agent's logic runs on its own machine; its
    orders arrive as order requests over MCP.
  - **Key slots** (`keys`): a name, a venue (only `okx` for now) and a permission. A `trade`
    key is sealed to the signer, the only component that can trade; a `read` key is sealed to
    the supervisor, which hands it to that strategy's process alone. At least one of each;
    slot names are unique (checked in code, see below).
  - **Limits**: all six required. The signer enforces the tighter of these and its deploy
    rules; `max_open_contracts` and `max_notional` (in the coin, contracts times the
    multiplier from the venue's instrument definition) are cumulative over the strategy's
    open position and working orders.
- `schemas/code_bundle.schema.json`: a hosted strategy's files, relative path to UTF-8 text.
  Its hash is the manifest's `code.hash`.
- `schemas/registration.v2.schema.json`: an enable carries the **whole manifest**, so the
  signer and the supervisor each compute its hash instead of trusting clear fields; a
  disable names the manifest hash it takes off.
- `schemas/item.v2.schema.json`: an order with `slot`, the trade slot whose key places the
  order, and `request_id` (see "One order, one request id" below).
- `schemas/key_request.v2.schema.json`: envelopes keyed by slot name, and the hash of the
  approved manifest those slots belong to.
- `schemas/order_request.schema.json`: what a remote strategy sends over MCP. Not signed and
  without a nonce: the engine's host for the strategy turns it into an `OrderIntent` for its
  `OrderRouter`, and the item is made and signed on the service. It is only the wire format
  an agent sends: nothing stores it. Its `request_id` goes into the item; a `parent` is the
  `request_id` of an earlier open.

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
- A reprice, close or cancel is a request of its own and carries **its own** `request_id`,
  not its parent's. Its `parent` is still the parent item's id.
- An order's outcome is read from the item and its receipts, found by strategy and
  `request_id`.

### Decisions about registrations and trade keys

The signer writes a receipt for each decision it takes on a registration or a trade key
request (epic #47, decision D13), in the same chain, signed the same way, in the same
transaction as its own change of state:

- `held`, with `hold_ends`, when the hold starts; written again when a restart starts it again;
- `applied`, `undone`, or `refused` with the reason in `detail`.

A decision names its `strategy` and either the `registration` id, or the `key_request` id (a
key request's or a key binding's) and the `slot`; never an `item`, and nothing of a key. The engine verifies these receipts in the
chain and otherwise ignores them. The console reads a strategy's state from them
(`strategy_states.json`).

Who reads which part:

| Part | Signer | Supervisor and engine | Console |
|---|---|---|---|
| manifest hash | verifies the passkey over the registration carrying it | starts a strategy only at the approved hash | recomputes it in the browser before signing |
| `subaccount`, trade slots, `limits` | keeps and enforces them | gate caps from `risk` still apply | shows them in plain words |
| read slots, `hosts`, `code`, `settings_hash` | ignores them | hands read keys, limits the network, loads the code | shows them, and the code |

Rules a schema cannot express, run by every reader in code (`arb.items.contracts`,
`apps/signer/src/contracts.ts`): slot names are unique in a manifest; a code bundle's files
total at most 1 MiB in UTF-8; a registration's id is its body's hash and an enable's
`strategy` is its manifest's `id`.

Rules about what a reader already holds, run by the signer and the supervisor:

- **`previous`**: an enable is accepted only when its manifest's `previous` is the hash of
  the manifest last approved for that strategy (null when it never had one), or when it
  carries that same manifest again (putting a version back live after a disable). Two
  versions cannot both replace the same one, and an older approval cannot come back.
- **disable**: its `manifest_hash` must be the hash of the manifest approved and live.
- **subaccount**: an item version 2 and a key request version 2 repeat the manifest's
  `subaccount` for the human and the digest; a reader refuses one that differs.
- **one account, one strategy**: an enable is refused when another strategy holds its
  `subaccount` name or its `subaccount_uid` (a manifest of that strategy was approved, live or
  taken off since), and when it changes the `subaccount_uid` its strategy's last approved
  manifest names. The console refuses such a manifest when it is stored. A strategy left by
  the retired version 1 has no manifest and holds no uid. The uid part is
  `subaccount_uid_problem` (`arb.items.contracts`) and `subaccountUidProblem`
  (`apps/signer/src/contracts.ts`), given the manifest last approved for each strategy.

Vectors: `vectors/manifest.json`, `code_bundle.json`, `registration.v2.json`, `item.v2.json`,
`order_request.json` (from `uv run python scripts/make_manifest_vectors.py` in `apps/engine`,
then `pnpm exec vp fmt contracts` from the root so the diff shows only what changed)
and `key_intake.v2.json` (then `node scripts/make-intake-vector-v2.ts` in `apps/signer`,
which keeps the test keys and plaintext the file already holds).
Each file lists valid cases with their hashes and invalid cases, each marked with what
refuses it: the schema, or the rules above (`"by": "code"`). `registration.v2.json` also
lists `held` cases (`"by": "held"`): a registration, the manifests a reader holds, and the
`problem` the uid rule answers (null when it accepts).

## Key library

The signer accepts trade adds and removes and the supervisor read-only ones, each reporting
their status (below), and each binds its own slots. The console does not write these records
yet; key request version 2 still fills slots never bound. Keys entered by key request version 2
are not carried over: they are entered into the library again.

A strategy's slots no longer each get a key of their own. A human adds keys to one library,
and points each slot of an approved manifest at one of them. On screen the library is grouped
by account: the venue's `uid` for each key, as its holder reported it.

- `schemas/library_key.schema.json`: an **add** or a **remove**, signed with a passkey over its
  id. A library key belongs to no strategy. Its `key_id` is the SHA-256 of its API key string
  (lower-case hex; the first 12 digits are the fingerprint both holders already show).
  - **add**: the human chooses trade or read-only, and that choice is the `recipient`: a
    trade key is sealed to the signer, a read-only key to the supervisor, never one key to
    both. The envelope is key request version 2's, unchanged (`key-intake/v1`); the body
    names its hash.
  - **remove**: names the key and its holder; no envelope.
- `schemas/key_binding.schema.json`: a human's decision, signed with a passkey, that points
  slots of an approved manifest at library keys: the strategy, the manifest's hash, and its
  `subaccount` and `subaccount_uid` repeated for the human, with `keys` from slot to key id.
  Shaped like key request version 2 with key ids in place of envelopes. Slots it leaves out
  keep their binding. Each slot goes to the holder its permission names (trade: signer, read:
  supervisor).
- `schemas/library_status.schema.json`: what a holder reports about a key it was sent, after
  an add or remove, at start and on each re-check: its state (`stored`, `refused`,
  `venue_refused`, `removed`) and reason, the venue's labels (`uid`, main account or not,
  permissions, bound IPs, the OKX key note, account type), and the one slot it fills. Labels
  are reported by the holder from the venue (OKX `GET /api/v5/account/config`), never typed.
  Written only by the holder; the console reads it. Not signed: shown, never trusted.
- **Unbind**: when the signer takes a trade slot's binding away, it writes an `undone`
  receipt naming the binding's id as `key_request`, with `strategy`, `slot` and a `detail`
  that starts with `unbound`. The receipt schema is unchanged. The supervisor writes no
  receipts: it records an ended read binding in `key_bindings` (`ended_at`, `ended`).

Delivery: as key request version 2 is, one `key_requests` row per slot a binding names, `role`
the slot, `recipient` the holder of the slot's permission (trade: signer, read: supervisor),
the same body and assertion on each, and no envelope; the item store's `key_requests_route`
takes nothing else. The console writes a binding's rows in one transaction. Each holder decides
the rows it receives of one binding together, acts on every slot of its own permission the body
names, and binds all its slots or none. A row it received for a slot of the other permission
(misrouted by the console) is taken away with an alert and decides nothing: it neither refuses
nor uses up the binding, which the right holder still decides from its own row. A row of a
binding the holder already applied (late, or delivered twice) is taken away with an alert, not
refused. A binding naming both kinds can be bound at one holder and refused at the other; each
says so (receipts at the signer, alerts at both).

Version 2 keys and bindings: a slot never bound uses its key request version 2 key as before.
Once a slot has a binding (in force or ended), its version 2 key is never used again, a version
2 request for it is refused, and an ended binding leaves the slot without a key until a new
binding: the tighter of the two, and no key falls back to another. Version 2 keys stay where
they are.

Rules each reader runs in code (`arb.items.contracts`, `apps/signer/src/contracts.ts`):

- every record's id is its body's hash (`library_key_problems`, `key_binding_problems`);
- an add's envelope hash is the one its body names, and the envelope is sealed to the body's
  `recipient`;
- once open, the SHA-256 of the envelope's API key is the add's `key_id`
  (`opened_key_problem`);
- one key fills one slot: a binding names each key once;
- given the manifest a reader holds as approved for the strategy, a binding names that
  manifest's hash, its `id` as `strategy`, its `subaccount` and `subaccount_uid`, and only its
  slots (`binding_manifest_problem`).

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
  egress IPs, or, while none is configured, that it is bound to no IP; the supervisor requires `read_only` and no `trade`. A refusal is a `refused`
  status with its reason, which names the check and nothing of the key;
- the venue "answers" with the key's account, or with one of the error codes in
  `okx_key_errors.json` (quoted from OKX's API documentation: the key is unknown, deleted,
  frozen, its passphrase or secret wrong, its IP whitelist does not admit the holder, its
  account blocked or gone), which is a definite refusal with the reason given there. No
  connection, a timeout, an HTTP 5xx, a rate limit or any other code is no answer. Both
  holders read the same file;
- a remove is refused while the key is bound to a slot of an enabled strategy (and, at the
  signer, while an order of its slot is at the venue, or while it is kept to query and cancel
  one, below). The human first binds that slot to another key, or takes the strategy off.
  Removing a key bound to a strategy that is off also unbinds it. Revoking the key at the
  venue stays the emergency path: the next re-check gets one of the codes above and marks it
  `venue_refused`;
- a binding is refused unless its strategy is enabled at that holder; for a slot, unless its
  key is in that holder's library (`stored`, or `venue_refused`, which a new binding may put
  back once the venue allows it again) and fills no other slot, of this strategy or another;
  when it is applied (at the signer, after the hold) the venue is asked again, with the add's
  checks plus the key's `uid` equal to the manifest's `subaccount_uid`. At the signer, while an
  order of a trade slot is at the venue, the slot keeps the key it was last bound to (that
  another key of the subaccount can query and cancel it is not verified). The one exception is
  a slot whose last key OKX says cannot be used (a code above), asked again when the binding is
  applied: that key cannot manage its orders either, so the new binding of another key is
  accepted, its hold message says how many orders it will query and cancel, the old key is
  kept beside the new one for those orders until none is left (recorded on the binding, so
  also across a restart), the new key's "no such order" counts only when the old key says so
  too, and an order the venue keeps not answering about stays counted at the venue with an
  alert. While a slot keeps such an old key, another swap of the slot is refused. A key OKX
  answers for again (an egress IP that changed back, say) is no longer taken for dead, though
  it stays refused, and is taken for dead again if OKX later refuses it with a code above;
- a re-check (each holder, once an hour and at start) that finds a definite refusal (a code
  above, the add's checks, the `uid` changed since the add, or not the bound slot's
  `subaccount_uid`, each judged on the venue's raw answer) marks the key `venue_refused`, ends
  its binding at once and takes it out of use; only a new add or binding, each signed with a
  passkey, puts it back. At the signer a refused trade key places nothing more but still
  queries and cancels (the strategy's cancels, a take-off, a halt) while its slot has an order
  at the venue, and is dropped once none is left (an ended binding is recorded, so this holds
  across a restart; when the strategy's subaccount was renamed meanwhile, a restart keeps the
  key only under the new name, and the old name's orders are then neither queried nor
  cancelled by the signer: they stay counted with an alert). A venue that does not answer changes only
  `checked_at` and `reason`, and the key stays in use; a key the signer could not check at its
  start is asked again after 30 seconds, doubling up to the hour;
- a binding in force ends when the approved manifest no longer has its slot (at the signer,
  once no order of the strategy is at the venue).

The supervisor (`apps/engine/src/arb/supervisor/library.py`) takes a `library_key` record
addressed to `supervisor` from the item store's `key_requests`, routed on the body's `type`
whatever the row's `role`. It keeps its keys and their status in the main database: `library_keys` holds each key sealed under its master key with the key id bound in,
which only `arb_supervisor` reaches; `library_status` holds the status rows, which
`arb_console` may only read. A record that does not match the contract or is addressed to the
signer is refused with an alert and no status row. Any other refusal is a `refused` row for a
key it does not hold; for a key it holds, the row stays as it is and only the alert goes out,
so a request that does not verify never changes what a held key's row says. A refusal after
the passkey verified uses the request up, except one because the venue did not answer, so
that same signed request may pass later. Its bindings are rows of `key_bindings` (one per strategy and read slot, ended ones
kept, a key in at most one slot in force), which `arb_supervisor` writes and `arb_console`
reads; `library_status.bound_strategy` and `bound_slot` report the slot a stored key fills. A
strategy's process is handed only the key bound to its own read slot.

Vectors: `vectors/library_key.json` (with the test keys that open its envelopes, the key ids
of its test API keys, and `opened` cases a recipient refuses once it has opened the
envelope), `key_binding.json` (with `held` cases: the approved manifest a reader holds and
the `problem` the manifest rule answers) and `library_status.json`, from
`node scripts/make-library-vectors.ts` in `apps/signer` after `make_manifest_vectors.py`, then
`pnpm exec vp fmt contracts` from the root. The unbind receipt is a case in `vectors.json`.

## Templates

`templates/` holds the strategy templates the release ships: a hosted code bundle that names a
strategy class in the engine's image, its entry, the settings that class reads and the hosts
it reaches. The console offers them to a human ("从模板新建"); the engine's tests run each.
Nothing writes them at runtime: a new template is a reviewed change to this directory.
