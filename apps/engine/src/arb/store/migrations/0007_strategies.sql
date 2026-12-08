-- The strategy list: instances are added, edited, put live and taken off from the console,
-- without a deploy. The console's control API writes the configuration; only the supervisor
-- marks one live, after verifying a human's passkey over it, and makes its item key.
CREATE TABLE strategies (
    id              text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,63}$'),
    venue           text NOT NULL DEFAULT 'okx',
    kind            text NOT NULL DEFAULT 'rule' CHECK (kind IN ('rule', 'agent')),
    subaccount      text NOT NULL CHECK (length(subaccount) BETWEEN 1 AND 64),
    strategy_path   text NOT NULL,
    config_path     text NOT NULL,
    config          jsonb NOT NULL,
    -- The public half of the strategy's item key; the sealed seed is in strategy_secrets.
    item_public_key text,
    enabled         boolean NOT NULL DEFAULT false,
    -- The configuration hash the human approved; a later edit stops the strategy.
    approved_hash   text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arb_control') THEN
    CREATE ROLE arb_control NOLOGIN;
  END IF;
END
$$;
REVOKE ALL ON strategies FROM PUBLIC;
GRANT SELECT ON strategies TO arb_control, arb_supervisor;
GRANT INSERT (id, subaccount, strategy_path, config_path, config) ON strategies TO arb_control;
GRANT UPDATE (subaccount, strategy_path, config_path, config, updated_at)
    ON strategies TO arb_control;
GRANT UPDATE (item_public_key, enabled, approved_hash, updated_at) ON strategies TO arb_supervisor;
