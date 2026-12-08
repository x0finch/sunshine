-- Runtime overrides of strategy parameters; absent rows mean "use the config file".
CREATE TABLE strategy_params (
    strategy        text NOT NULL,
    key             text NOT NULL,
    value           text NOT NULL,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (strategy, key)
);

-- A row means the operator paused new opens for that strategy.
CREATE TABLE strategy_pause (
    strategy        text PRIMARY KEY,
    paused_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE control_log (
    id              bigserial PRIMARY KEY,
    ts              timestamptz NOT NULL,
    user_id         text NOT NULL,
    command         text NOT NULL,
    outcome         text NOT NULL
);
