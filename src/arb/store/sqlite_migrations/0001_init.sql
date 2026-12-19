-- The PostgreSQL schema (store/migrations) as one file. Amounts are TEXT, not NUMERIC:
-- NUMERIC affinity turns a decimal into a float. Times are UTC text in one fixed
-- width, so text order is time order.
CREATE TABLE decisions (
    day             TEXT PRIMARY KEY,
    done            INTEGER NOT NULL,
    action          TEXT NOT NULL,
    reason          TEXT NOT NULL,
    index_price     TEXT,
    moving_average  TEXT,
    target          TEXT,
    instrument_id   TEXT,
    delta           TEXT,
    contracts       TEXT NOT NULL DEFAULT '0',
    filled          TEXT NOT NULL DEFAULT '0',
    updated_at      TEXT NOT NULL
);

CREATE TABLE fills (
    id              INTEGER PRIMARY KEY,
    order_id        TEXT NOT NULL,
    instrument_id   TEXT NOT NULL,
    side            TEXT NOT NULL,
    contracts       TEXT NOT NULL,
    price           TEXT NOT NULL,
    fee             TEXT NOT NULL,
    ts              TEXT NOT NULL
);

CREATE TABLE equity_snapshots (
    ts              TEXT PRIMARY KEY,
    equity          TEXT NOT NULL,
    position_value  TEXT,
    margin_ratio    TEXT
);

CREATE TABLE risk_events (
    id              INTEGER PRIMARY KEY,
    ts              TEXT NOT NULL,
    rule            TEXT NOT NULL,
    detail          TEXT NOT NULL,
    outcome         TEXT NOT NULL
);

CREATE TABLE orders_sent (
    id              INTEGER PRIMARY KEY,
    day             TEXT NOT NULL,
    cycle_id        TEXT NOT NULL,
    intent          TEXT NOT NULL,
    ts              TEXT NOT NULL
);
CREATE INDEX orders_sent_day ON orders_sent (day);

CREATE TABLE trading_state (
    id              INTEGER PRIMARY KEY CHECK (id = 1),
    state           TEXT NOT NULL,
    reason          TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);
INSERT INTO trading_state (id, state, reason, updated_at)
VALUES (1, 'ACTIVE', '', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE strategy_params (
    strategy        TEXT NOT NULL,
    key             TEXT NOT NULL,
    value           TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    PRIMARY KEY (strategy, key)
);

CREATE TABLE strategy_pause (
    strategy        TEXT PRIMARY KEY,
    paused_at       TEXT NOT NULL
);

CREATE TABLE control_log (
    id              INTEGER PRIMARY KEY,
    ts              TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    command         TEXT NOT NULL,
    outcome         TEXT NOT NULL
);

CREATE TABLE open_params (
    strategy        TEXT NOT NULL,
    key             TEXT NOT NULL,
    value           TEXT NOT NULL,
    PRIMARY KEY (strategy, key)
);

-- Each history import from another database, so one cannot run twice.
CREATE TABLE imports (
    source          TEXT PRIMARY KEY,
    imported_at     TEXT NOT NULL,
    summary         TEXT NOT NULL
);
