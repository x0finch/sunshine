# Contracts

What the engine, the signing machine and the console exchange through the item store. All
three must agree byte for byte. Each file here says what it is in its own `description`; this
page holds only what no single file can.

## Encoding

- A record's id is the SHA-256 of its body's RFC 8785 (JCS) encoding. Python uses `rfc8785`,
  TypeScript uses `canonicalize`.
- A signature is Ed25519 over the 32 raw bytes of the id, base64url without padding. A human's
  approval is a WebAuthn assertion (P-256) whose challenge is those 32 bytes.
- Prices and sizes are decimal strings with no trailing zeros; timestamps are UTC to the
  second.
- `clOrdId` is the first 32 hex digits of an item's id.
- A short code is the id's 32 bytes in Base58 (Bitcoin alphabet), first 8 characters.
- A key's id is the SHA-256 of its API key string, in lower-case hex; its first 12 digits are
  the fingerprint.

## Rules a schema cannot express

Every reader runs them in code: `arb.items.contracts` and `apps/signer/src/contracts.ts`. A
vector such a rule refuses is marked `"by": "code"`; one a reader refuses from what it already
holds is marked `"by": "held"`.

## State machines

`machines/` holds one file per state machine of v3 (`schemas/machine.schema.json`). For an event,
the first transition that names the state and whose guard holds is taken; one without `to` stays
where it is; an event with no transition changes nothing and is logged. `label` is what the
console shows. `apps/engine/tests/test_machines.py` refuses a state nothing reaches, a dead end
and a transition that can never be taken.

## Vectors

Every implementation's tests reproduce every case in `vectors/`. After a schema change, rebuild
them and review the diff:

```
cd apps/engine && uv run python scripts/make_contract_vectors.py   # signed with the RFC 8032 test key
cd apps/engine && uv run python scripts/make_manifest_vectors.py
cd apps/engine && uv run python scripts/make_source_vectors.py     # data sources and dashboard cards
cd apps/signer && node scripts/make-library-vectors.ts             # after the one above
pnpm exec vp fmt contracts                                         # from the root
```

## Key library

One library of exchange keys: `schemas/library_key.schema.json` is an add or a remove, and
`schemas/library_status.schema.json` is what a holder reports of a key. A trade key is sealed to
the signer and a read-only key to the supervisor, never one key to both. Both holders run
`library_key_problems` and `opened_key_problem`, and read the same OKX codes as a definite
refusal (`okx_key_errors.json`).

## Templates

`templates/` is written by `apps/engine/scripts/make_templates.py` from
`apps/engine/templates/<id>/`. Nothing writes it at runtime: a new template is a reviewed
change.
