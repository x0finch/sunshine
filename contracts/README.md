# Contracts

What the engine, the signing machine and the approval page exchange through the item
store. All three must agree byte for byte.

- `schemas/`: JSON Schema (2020-12) for items and receipts. Prices and sizes are decimal
  strings with no trailing zeros; timestamps are UTC to the second.
- Encoding: RFC 8785 (JCS), then SHA-256. The hash is the record's id. Python uses
  `rfc8785`, TypeScript uses `canonicalize`.
- Signatures: Ed25519 over the 32 raw bytes of the id, base64url without padding.
  `clOrdId` is the first 32 hex digits of an item's id.
- `vectors/vectors.json`: shared test cases, signed with the RFC 8032 test key. Rebuild
  with `uv run python scripts/make_contract_vectors.py` in `apps/engine` after a schema
  change and review the diff. Every implementation's tests reproduce each case.
- `vectors/registration.json`: a strategy registration with the optional `limits`, its
  `item_public_key` the RFC 8032 test key. Every implementation that reads registrations
  validates it and reproduces its id.
- `vectors/short_code.json`: item id to short code (Base58, Bitcoin alphabet, first 8
  characters), shown by the signer's Telegram digest and the console's approval page. Both
  reproduce every case.

The approval a human signs with a passkey (P-256, WebAuthn) is a separate record, not yet
defined here.

## Version 2: manifests, hosted and remote strategies

Added side by side with version 1. **Every version 1 schema and vector stays valid and
unchanged** until each module (signer, engine, console) has switched to version 2 in its own
work; a module that has switched still reads version 1 records it already holds.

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
  disable names the manifest hash it takes off. Replaces version 1's `subaccount`,
  `config_hash` and `limits`.
- `schemas/item.v2.schema.json`: version 1 plus `slot`, the trade slot whose key places the
  order.
- `schemas/key_request.v2.schema.json`: envelopes keyed by slot name, and the hash of the
  approved manifest those slots belong to. The envelope format is version 1's.
- `schemas/order_request.schema.json`: what a remote strategy sends over MCP. Not signed and
  without a nonce: the engine's host for the strategy turns it into an `OrderIntent` for its
  `OrderRouter`, and the item is made and signed on the service. `request_id` makes a retry
  harmless; a `parent` is the `request_id` of an earlier open.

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

Vectors: `vectors/manifest.json`, `code_bundle.json`, `registration.v2.json`, `item.v2.json`,
`order_request.json` (from `uv run python scripts/make_manifest_vectors.py` in `apps/engine`)
and `key_intake.v2.json` (then `node scripts/make-intake-vector-v2.ts` in `apps/signer`).
Each file lists valid cases with their hashes and invalid cases, each marked with what
refuses it: the schema, or the rules above (`"by": "code"`).
