# v2 setup: the steps only a human can take

Everything below handles a key, a password or an approval, so an agent does not do it.
Work through it in order; each step names what it unblocks.

## 1. Item store database

1. Create a separate PostgreSQL database for the item store (for example a new Neon
   project). It must not be the main database.
2. Apply the schema as the owner:
   `ITEM_STORE_OWNER_URL=... pnpm --filter @sunshine/signer db:migrate`.
   This creates the append-only tables and the NOLOGIN roles `item_engine` and
   `item_signer`.
3. Give each role a password and the right to log in:
   `ALTER ROLE item_engine LOGIN PASSWORD '...'; ALTER ROLE item_signer LOGIN PASSWORD '...';`
   The engine connects as `item_engine`, the signer as `item_signer`.

## 2. Main database

`uv run python -m arb.cli migrate` applies engine migrations up to
`0005_receipt_head.sql`.

## 3. Console

1. Database: `WEB_DATABASE_OWNER_URL=... pnpm --filter @sunshine/web db:migrate` creates
   the `web` schema. Run the console with a role limited to that schema.
2. Environment: `WEB_DATABASE_URL`, `BETTER_AUTH_URL` (the public URL),
   `BETTER_AUTH_SECRET` (at least 32 random bytes), `ALLOWED_EMAILS` (comma separated),
   `ENGINE_URL`.
3. Sign up with an allowed email (password of 12 characters or more), open
   **Passkey**, create the approval passkey, and copy the credential id and public key
   it shows.

## 4. Signer

1. Copy `apps/signer/config.example.json`, fill in `passkey` from step 3 (`rpId` and
   `origin` are the console's host and URL), the rules, and each strategy's public key
   and subaccount.
2. Environment: `SIGNER_CONFIG`, `ITEM_STORE_URL` (as `item_signer`),
   `SIGNER_STATE_PATH` (a persistent volume; losing it puts the signer in tighten-only
   mode), `SIGNER_RECEIPT_KEY_SEED` (32-byte hex Ed25519 seed),
   `OKX_TRADE_API_KEY`, `OKX_TRADE_API_SECRET`, `OKX_TRADE_API_PASSPHRASE`
   (an OKX demo trade key first, bound to the signer's egress IP), optionally
   `SIGNER_HEARTBEAT_URL`.
3. `pnpm --filter @sunshine/signer start`.

## 5. Demo trial

With demo keys, approve one small order from the console and check that the console,
the signer's receipts and OKX agree. The signer's OKX client has been tested only
against fakes so far; this is its first contact with the venue.

## Not built yet

- The engine's control interface the console calls (`GET /v1/items/pending`,
  `GET /v1/items/pending/:id`, `POST /v1/approvals`). The console was tested against a
  stub.
- Wiring `SignerBroker` and `ItemClient` into the engine runtime (configuration and
  environment variables for the item store and the strategy's signing key).
- The process manager and per-strategy key generation.
- Deployment files for the signer and the console.
