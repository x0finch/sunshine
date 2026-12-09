-- Decision D10, part 2: what every strategy's trusted process (its warden, or a remote host)
-- keeps beside the order path, and how an operator reaches it. Each warden writes only its
-- own strategy's rows; it connects with the strategy processes' own URL (DATABASE_URL).

-- A strategy's memory across restarts, asked for by its code through its warden. Bounded in
-- the warden (key and value length, number of keys).
CREATE TABLE strategy_state (
    strategy        text NOT NULL,
    key             text NOT NULL,
    value           text NOT NULL,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (strategy, key)
);

-- An operator's request to buy back a strategy's positions now. The strategy's warden takes
-- it up (taken_at) and closes through its own gate and OrderRouter.
CREATE TABLE strategy_close_requests (
    id              bigserial PRIMARY KEY,
    strategy        text NOT NULL,
    requested_at    timestamptz NOT NULL DEFAULT now(),
    requested_by    text NOT NULL,
    taken_at        timestamptz
);
CREATE INDEX strategy_close_requests_open ON strategy_close_requests (strategy)
    WHERE taken_at IS NULL;

-- The account as a strategy's warden last read it with its read-only key: for the
-- operator's status page, never for a decision.
CREATE TABLE strategy_accounts (
    strategy        text PRIMARY KEY,
    ts              timestamptz NOT NULL,
    equity          numeric,
    margin_ratio    numeric,
    -- [{"instrument": ..., "contracts": ...}]
    positions       jsonb NOT NULL DEFAULT '[]'
);

REVOKE ALL ON strategy_state, strategy_close_requests, strategy_accounts FROM PUBLIC;
-- The operator bot runs in the supervisor: it reads each strategy's account and state,
-- pauses and resumes opens, asks for a close and records what it did.
GRANT SELECT ON strategy_accounts TO arb_supervisor;
GRANT SELECT, INSERT, DELETE ON strategy_pause TO arb_supervisor;
GRANT INSERT ON strategy_close_requests TO arb_supervisor;
GRANT USAGE ON SEQUENCE strategy_close_requests_id_seq TO arb_supervisor;
GRANT INSERT ON control_log TO arb_supervisor;
GRANT USAGE ON SEQUENCE control_log_id_seq TO arb_supervisor;
