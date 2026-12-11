-- The supervisor's share of the key library (contracts/README.md, "Key library"): read-only
-- keys a human added by themselves, named by key id, belonging to no strategy until a slot
-- is bound to one. Keys entered by key request version 2 stay in strategy_secrets and are not
-- carried over.

-- What the supervisor reports about each key it was sent, and the console reads
-- (contracts/schemas/library_status.schema.json; holder and venue are always supervisor and
-- okx here). The venue's labels are all set or all null. Nothing here is a key.
CREATE TABLE library_status (
    key_id      text PRIMARY KEY CHECK (key_id ~ '^[0-9a-f]{64}$'),
    state       text NOT NULL CHECK (state IN ('stored', 'refused', 'venue_refused', 'removed')),
    reason      text CHECK (char_length(reason) BETWEEN 1 AND 500),
    checked_at  timestamptz NOT NULL,
    request     text NOT NULL CHECK (request ~ '^[0-9a-f]{64}$'),
    uid         text,
    is_main     boolean,
    perm        text[],
    ip          text[],
    okx_label   text,
    acct_type   text,
    CHECK (num_nulls(uid, is_main, perm, ip, okx_label, acct_type) IN (0, 6)),
    CHECK (state <> 'stored' OR is_main = false),
    CHECK (state NOT IN ('refused', 'venue_refused') OR reason IS NOT NULL)
);

-- The sealed keys, under the supervisor's master key with the key id bound in. A held key
-- always has its status row: both are written in one transaction.
CREATE TABLE library_keys (
    key_id      text PRIMARY KEY REFERENCES library_status (key_id),
    sealed      text NOT NULL,
    request     text NOT NULL,
    stored_at   timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON library_status, library_keys FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON library_status TO arb_supervisor;
GRANT SELECT, INSERT, UPDATE, DELETE ON library_keys TO arb_supervisor;
-- The console shows the status; it adds and removes keys only by passkey-signed requests in
-- the item store, and never reaches the sealed keys.
GRANT SELECT ON library_status TO arb_console;
