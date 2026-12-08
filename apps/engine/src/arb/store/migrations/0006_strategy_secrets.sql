-- Read-only exchange keys and item signing keys, sealed under the supervisor's master key,
-- which never enters the database. Only the supervisor's account may touch these tables.
CREATE TABLE strategy_secrets (
    strategy        text NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('okx_read', 'item_key')),
    sealed          text NOT NULL,
    -- What may be shown: a key's fingerprint, or an item key's public half.
    public_info     text NOT NULL,
    request_id      text,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (strategy, kind)
);

-- Ids of key requests already used: a replay could otherwise restore an old key.
CREATE TABLE key_requests_used (
    id              text PRIMARY KEY,
    expires_at      timestamptz NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arb_supervisor') THEN
    CREATE ROLE arb_supervisor NOLOGIN;
  END IF;
END
$$;
REVOKE ALL ON strategy_secrets, key_requests_used FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON strategy_secrets TO arb_supervisor;
GRANT SELECT, INSERT, DELETE ON key_requests_used TO arb_supervisor;
-- It may halt a strategy that keeps crashing; only a human resumes it.
GRANT SELECT, INSERT, UPDATE ON trading_state TO arb_supervisor;
