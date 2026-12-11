-- Every change of a strategy's trading state, whoever made it (issue #72, phase 2): a
-- strategy's risk monitor tightening it, the supervisor halting one that keeps crashing, the
-- operator halting '*', a human's passkey resuming it. A trigger on `trading_state` records
-- each change, so no writer has to remember to, and the history cannot be edited afterwards.
CREATE TABLE trading_state_history (
    pos             bigserial PRIMARY KEY,
    strategy        text NOT NULL,
    state           text NOT NULL,
    reason          text NOT NULL,
    changed_at      timestamptz NOT NULL
);
CREATE INDEX trading_state_history_strategy ON trading_state_history (strategy, pos);

CREATE TRIGGER trading_state_history_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON trading_state_history
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();

-- Runs as the owner, so the writers of `trading_state` need no grant on the history. A write
-- that changes neither the state nor the reason (an upsert that repeats them) is not a change.
-- The record never stands in the way of the change: a halt must always be written, so when the
-- history cannot take a row the state is still changed and the database logs a warning.
CREATE OR REPLACE FUNCTION arb_record_trading_state() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.state = OLD.state AND NEW.reason = OLD.reason THEN
    RETURN NEW;
  END IF;
  BEGIN
    INSERT INTO trading_state_history (strategy, state, reason, changed_at)
        VALUES (NEW.strategy, NEW.state, NEW.reason, NEW.updated_at);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'trading_state_history: % % not recorded: %', NEW.strategy, NEW.state, SQLERRM;
  END;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION arb_record_trading_state() FROM PUBLIC;
CREATE TRIGGER trading_state_history_record AFTER INSERT OR UPDATE ON trading_state
    FOR EACH ROW EXECUTE FUNCTION arb_record_trading_state();

-- The history starts with each state as it is now; earlier changes were not recorded.
INSERT INTO trading_state_history (strategy, state, reason, changed_at)
    SELECT strategy, state, reason, updated_at FROM trading_state ORDER BY updated_at, strategy;

REVOKE ALL ON trading_state_history FROM PUBLIC;
GRANT SELECT ON trading_state_history TO arb_console;
