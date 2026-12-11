-- The supervisor's key bindings (contracts/README.md, "Key library"): which library key fills
-- each read slot of a strategy, by a human's passkey-signed key_binding. A row is never
-- deleted: an ended binding stays, so a slot once bound never falls back to a key stored by key
-- request version 2. Only the supervisor writes; the console reads.
CREATE TABLE key_bindings (
    strategy    text NOT NULL,
    slot        text NOT NULL CHECK (slot ~ '^[a-z][a-z0-9-]{0,31}$'),
    key_id      text NOT NULL REFERENCES library_status (key_id),
    request     text NOT NULL CHECK (request ~ '^[0-9a-f]{64}$'),
    bound_at    timestamptz NOT NULL,
    ended_at    timestamptz,
    ended       text CHECK (char_length(ended) BETWEEN 1 AND 500),
    PRIMARY KEY (strategy, slot),
    CHECK ((ended_at IS NULL) = (ended IS NULL))
);

-- One key fills one slot.
CREATE UNIQUE INDEX key_bindings_one_slot_per_key ON key_bindings (key_id) WHERE ended_at IS NULL;

-- The slot a key fills, as library_status.schema.json reports it: only a stored key fills one.
ALTER TABLE library_status
    ADD COLUMN bound_strategy text,
    ADD COLUMN bound_slot text,
    ADD CONSTRAINT library_status_bound CHECK ((bound_strategy IS NULL) = (bound_slot IS NULL)),
    ADD CONSTRAINT library_status_bound_stored CHECK (state = 'stored' OR bound_strategy IS NULL);

-- Every binding the supervisor applied, by id, kept after a newer binding replaces it in its
-- slot: a late row of an older binding is then recognised as applied, not refused.
CREATE TABLE key_bindings_applied (
    request     text PRIMARY KEY CHECK (request ~ '^[0-9a-f]{64}$'),
    applied_at  timestamptz NOT NULL
);

REVOKE ALL ON key_bindings_applied FROM PUBLIC;
GRANT SELECT, INSERT ON key_bindings_applied TO arb_supervisor;

REVOKE ALL ON key_bindings FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON key_bindings TO arb_supervisor;
GRANT SELECT ON key_bindings TO arb_console;
