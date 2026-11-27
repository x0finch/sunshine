-- The parameter values each strategy's current position was opened with, replaced at
-- every open. Compared with strategy_params to show which changes are still pending.
CREATE TABLE open_params (
    strategy        text NOT NULL,
    key             text NOT NULL,
    value           text NOT NULL,
    PRIMARY KEY (strategy, key)
);
