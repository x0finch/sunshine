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
- A cancel needs no approval and goes from `received` straight to the venue.
- When the database cannot be reached, the signer places nothing: the process alerts on
  standard error and stops, and Fly restarts it. It never falls back to memory or a file.
- An empty database with receipts already in the item store means the state was lost: the
  signer rebuilds its items from the receipts and only reduces risk until a human resumes.
- Trade keys are stored as before: AES-256-GCM under `SIGNER_MASTER_KEY`, the subaccount as
  associated data. The master key never enters the database, and no plaintext key is
  written, logged or sent as a query parameter.
- One-time import: on its first start with an empty database, a signer that finds
  `state.json` or `vault.json` at `SIGNER_STATE_PATH` / `SIGNER_VAULT_PATH` imports them in
  one transaction, rebuilds its items from the receipts once, and renames the files
  `*.imported`. Nothing else reads them; a database that holds anything is never imported
  into.
