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
