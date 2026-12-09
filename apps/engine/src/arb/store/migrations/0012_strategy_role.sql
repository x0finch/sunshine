-- The role of the strategy processes' own URL (DATABASE_URL): every warden, every remote
-- host's relay, and the built-in strategy's live node. It reaches the risk state and the rows
-- beside the order path, nothing else: not the strategies table, the sealed keys, the
-- manifests and code, the control API's queues, nor whatever schema a later migration adds.
-- All strategy processes share it; which strategy's rows a process writes is chosen by the
-- engine's own code (`store/postgres.py`, `store/warden_tables.py`), never by strategy code,
-- which has no database connection.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arb_strategy') THEN
        CREATE ROLE arb_strategy NOLOGIN;
    END IF;
END
$$;

-- To check that the schema is migrated before it starts.
GRANT SELECT ON schema_migrations TO arb_strategy;
-- The risk store (`PostgresStore`).
GRANT SELECT, INSERT, UPDATE ON decisions TO arb_strategy;
GRANT INSERT ON fills TO arb_strategy;
GRANT USAGE ON SEQUENCE fills_id_seq TO arb_strategy;
GRANT SELECT, INSERT ON equity_snapshots TO arb_strategy;
GRANT INSERT ON risk_events TO arb_strategy;
GRANT USAGE ON SEQUENCE risk_events_id_seq TO arb_strategy;
GRANT SELECT, INSERT ON orders_sent TO arb_strategy;
GRANT USAGE ON SEQUENCE orders_sent_id_seq TO arb_strategy;
GRANT SELECT, INSERT, UPDATE ON trading_state TO arb_strategy;
-- The built-in strategy's tunables and the operator's commands, while its live node still
-- answers Telegram itself (TELEGRAM_CONTROL unset).
GRANT SELECT, INSERT, UPDATE, DELETE ON strategy_params TO arb_strategy;
GRANT SELECT, INSERT, DELETE ON open_params TO arb_strategy;
GRANT SELECT, INSERT, DELETE ON strategy_pause TO arb_strategy;
GRANT INSERT ON control_log TO arb_strategy;
GRANT USAGE ON SEQUENCE control_log_id_seq TO arb_strategy;
-- The receipt chain's head the engine has verified (`items/client.py`).
GRANT SELECT, INSERT, UPDATE ON receipt_head TO arb_strategy;
-- Beside the order path (`store/warden_tables.py`).
GRANT SELECT, INSERT, UPDATE, DELETE ON strategy_state TO arb_strategy;
GRANT SELECT, UPDATE ON strategy_close_requests TO arb_strategy;
-- SELECT: an upsert reads the row it replaces.
GRANT SELECT, INSERT, UPDATE ON strategy_accounts TO arb_strategy;

-- A fill read from a signer's receipt has no fee: the receipt does not carry one. Absent, not
-- zero; the account's equity, read from the venue, includes it.
ALTER TABLE fills ALTER COLUMN fee DROP NOT NULL;
