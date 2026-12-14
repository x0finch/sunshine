-- #93: what runs of each strategy is one state machine in the supervisor
-- (contracts/strategy_lifecycle.json). The supervisor stores the current state and appends
-- every transition with its reason and time; the console reads both and derives nothing.
CREATE TABLE strategy_lifecycle (
    strategy      text PRIMARY KEY REFERENCES strategies (id),
    state         text NOT NULL
                  CHECK (state IN ('draft', 'starting', 'running', 'restarting', 'stopping', 'off')),
    entered_at    timestamptz NOT NULL,
    -- The manifest hash and the applied registration its processes were last started with.
    version       text,
    registration  text,
    -- When restarting ends; null in every other state.
    restart_at    timestamptz,
    -- Entries into restarting within the crash window, for the backoff.
    attempts      timestamptz[] NOT NULL DEFAULT '{}'
);

CREATE TABLE strategy_transitions (
    pos         bigserial PRIMARY KEY,
    strategy    text NOT NULL REFERENCES strategies (id),
    from_state  text NOT NULL,
    to_state    text NOT NULL,
    event       text NOT NULL,
    detail      text,
    version     text,
    at          timestamptz NOT NULL
);
CREATE INDEX strategy_transitions_by_strategy ON strategy_transitions (strategy, pos);
CREATE TRIGGER strategy_transitions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON strategy_transitions
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();

REVOKE ALL ON strategy_lifecycle, strategy_transitions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON strategy_lifecycle TO arb_supervisor;
GRANT SELECT, INSERT ON strategy_transitions TO arb_supervisor;
GRANT USAGE ON SEQUENCE strategy_transitions_pos_seq TO arb_supervisor;
GRANT SELECT ON strategy_lifecycle, strategy_transitions TO arb_console;
-- The first heartbeat moves starting to running, and a lost one restarts it.
GRANT SELECT (strategy, beat_at) ON strategy_reports TO arb_supervisor;
