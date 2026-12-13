-- #77: a manifest is a name, a description and code. A strategy's environment and its two keys
-- are chosen in its passkey-signed enable (registration.v3.schema.json); the subaccount it
-- trades on is the one its keys belong to, by the venue uid the enable names. The supervisor
-- records them when it applies the enable, and reads with the read key named here.
ALTER TABLE strategies ALTER COLUMN subaccount DROP NOT NULL;
ALTER TABLE strategies
    ADD COLUMN trade_key text CHECK (trade_key ~ '^[0-9a-f]{64}$'),
    ADD COLUMN read_key text CHECK (read_key ~ '^[0-9a-f]{64}$'),
    ADD COLUMN subaccount_uid text CHECK (subaccount_uid ~ '^[0-9]{1,32}$');
GRANT UPDATE (trade_key, read_key, subaccount_uid) ON strategies TO arb_supervisor;
-- Strategies put live with a manifest of the retired format stop; the console lists them as
-- legacy, and the human enables a new version to run one again.
UPDATE strategies SET enabled = false, updated_at = now() WHERE kind = 'agent';

-- The limits a human set on a strategy's parameter page (limit_change.schema.json), below the
-- caps of config/risk.yaml. The supervisor writes the value in force after its own check; the
-- strategy's warden reads it into its risk gate, which applies the lower of it and the cap. A
-- limit without a row is at its cap; a new enable starts from the caps.
CREATE TABLE strategy_limits (
    strategy    text NOT NULL REFERENCES strategies (id),
    "limit"     text NOT NULL CHECK ("limit" IN ('max_leverage', 'max_open_cycles_per_day',
                    'max_orders_per_day', 'max_sell_discount_to_mark', 'max_buy_premium_to_mark')),
    value       text NOT NULL CHECK (value ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$'),
    request     char(64) NOT NULL,
    set_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (strategy, "limit")
);
REVOKE ALL ON strategy_limits FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON strategy_limits TO arb_supervisor;
GRANT SELECT ON strategy_limits TO arb_strategy, arb_console;

-- No key bindings and no keys for a manifest's slots: a library key serves the one strategy
-- whose enable names it.
DROP TABLE key_bindings;
DROP TABLE key_bindings_applied;
DROP TABLE read_key_refusals;
ALTER TABLE library_status DROP COLUMN bound_slot;

-- No close passes on one signature: each close the strategy sends waits for its own approval.
ALTER TABLE strategy_close_requests DROP COLUMN close_request;
