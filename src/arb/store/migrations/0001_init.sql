CREATE TABLE decisions (
    day             date PRIMARY KEY,
    done            boolean NOT NULL,
    action          text NOT NULL,
    reason          text NOT NULL,
    index_price     numeric,
    moving_average  numeric,
    target          text,
    instrument_id   text,
    delta           numeric,
    contracts       numeric NOT NULL DEFAULT 0,
    filled          numeric NOT NULL DEFAULT 0,
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fills (
    id              bigserial PRIMARY KEY,
    order_id        text NOT NULL,
    instrument_id   text NOT NULL,
    side            text NOT NULL,
    contracts       numeric NOT NULL,
    price           numeric NOT NULL,
    fee             numeric NOT NULL,
    ts              timestamptz NOT NULL
);

CREATE TABLE equity_snapshots (
    ts              timestamptz PRIMARY KEY,
    equity          numeric NOT NULL,
    position_value  numeric,
    margin_ratio    numeric
);

CREATE TABLE risk_events (
    id              bigserial PRIMARY KEY,
    ts              timestamptz NOT NULL,
    rule            text NOT NULL,
    detail          text NOT NULL,
    outcome         text NOT NULL
);

CREATE TABLE orders_sent (
    id              bigserial PRIMARY KEY,
    day             date NOT NULL,
    cycle_id        text NOT NULL,
    intent          text NOT NULL,
    ts              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_sent_day ON orders_sent (day);

-- Single row. Only a human moves it back towards ACTIVE.
CREATE TABLE trading_state (
    id              boolean PRIMARY KEY DEFAULT true CHECK (id),
    state           text NOT NULL,
    reason          text NOT NULL,
    updated_at      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO trading_state (state, reason) VALUES ('ACTIVE', '');
