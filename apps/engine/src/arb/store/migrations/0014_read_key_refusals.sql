-- Read keys the supervisor refused, so the console's key page can say why (issue #48 A1).
-- Nothing of the key is kept: the request id, the slot and the reason only.
CREATE TABLE read_key_refusals (
    request_id  text PRIMARY KEY,
    strategy    text NOT NULL,
    slot        text NOT NULL,
    reason      text NOT NULL,
    at          timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON read_key_refusals FROM PUBLIC;
GRANT SELECT, INSERT ON read_key_refusals TO arb_supervisor;
GRANT SELECT ON read_key_refusals TO arb_console;
