-- Which approval passkey the supervisor was deployed with (its credential id, or NULL when
-- none is set), written when it starts, for the console's passkey page. Display only: the
-- supervisor verifies against its deploy config and never reads this back.
CREATE TABLE approval_passkey (
    one            boolean PRIMARY KEY DEFAULT true CHECK (one),
    credential_id  text,
    written_at     timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON approval_passkey FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON approval_passkey TO arb_supervisor;
GRANT SELECT ON approval_passkey TO arb_console;
