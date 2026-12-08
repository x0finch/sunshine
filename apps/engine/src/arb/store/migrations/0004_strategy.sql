-- One database for many strategies: every record says whose it is. Rows written before
-- this migration belong to the only strategy that existed.
ALTER TABLE decisions ADD COLUMN strategy text NOT NULL DEFAULT 'SmaStrike-001';
ALTER TABLE decisions ALTER COLUMN strategy DROP DEFAULT;
ALTER TABLE decisions DROP CONSTRAINT decisions_pkey;
ALTER TABLE decisions ADD PRIMARY KEY (strategy, day);

ALTER TABLE fills ADD COLUMN strategy text NOT NULL DEFAULT 'SmaStrike-001';
ALTER TABLE fills ALTER COLUMN strategy DROP DEFAULT;

ALTER TABLE equity_snapshots ADD COLUMN strategy text NOT NULL DEFAULT 'SmaStrike-001';
ALTER TABLE equity_snapshots ALTER COLUMN strategy DROP DEFAULT;
ALTER TABLE equity_snapshots DROP CONSTRAINT equity_snapshots_pkey;
ALTER TABLE equity_snapshots ADD PRIMARY KEY (strategy, ts);

ALTER TABLE risk_events ADD COLUMN strategy text NOT NULL DEFAULT 'SmaStrike-001';
ALTER TABLE risk_events ALTER COLUMN strategy DROP DEFAULT;

ALTER TABLE orders_sent ADD COLUMN strategy text NOT NULL DEFAULT 'SmaStrike-001';
ALTER TABLE orders_sent ALTER COLUMN strategy DROP DEFAULT;
DROP INDEX orders_sent_day;
CREATE INDEX orders_sent_strategy_day ON orders_sent (strategy, day);

-- One row per strategy plus the row '*', which holds every strategy. The gate obeys
-- whichever of a strategy's row and '*' is tighter.
ALTER TABLE trading_state RENAME TO trading_state_old;
CREATE TABLE trading_state (
    strategy        text PRIMARY KEY,
    state           text NOT NULL,
    reason          text NOT NULL,
    updated_at      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO trading_state (strategy, state, reason, updated_at)
    SELECT 'SmaStrike-001', state, reason, updated_at FROM trading_state_old;
INSERT INTO trading_state (strategy, state, reason) VALUES ('*', 'ACTIVE', '');
DROP TABLE trading_state_old;
