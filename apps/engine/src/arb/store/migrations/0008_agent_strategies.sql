-- Strategies an outside agent proposes: manifests, code bundles and settings, each stored by
-- the hash of its content and never changed or removed. A new version is a new row with a new
-- hash; what runs is only ever the hash a human's passkey approved (the supervisor checks the
-- passkey itself and reads these rows only to find the content of that hash).
CREATE OR REPLACE FUNCTION arb_refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END
$$;

-- Which agent a strategy belongs to; fixed when its first manifest arrives.
ALTER TABLE strategies ADD COLUMN agent text;
ALTER TABLE strategies ADD CONSTRAINT strategies_agent CHECK ((kind = 'agent') = (agent IS NOT NULL));

CREATE TABLE manifests (
    hash            text PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
    strategy        text NOT NULL REFERENCES strategies (id),
    body            jsonb NOT NULL,
    submitted_by    text NOT NULL,
    submitted_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX manifests_strategy ON manifests (strategy, submitted_at);

CREATE TABLE code_bundles (
    hash            text PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
    body            jsonb NOT NULL,
    submitted_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE strategy_settings (
    hash            text PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
    body            jsonb NOT NULL,
    submitted_at    timestamptz NOT NULL DEFAULT now()
);

-- Who submitted a bundle or settings: content is shared by hash, but an agent may only read
-- or name what it submitted itself.
CREATE TABLE submissions (
    kind            text NOT NULL CHECK (kind IN ('code_bundle', 'settings')),
    hash            text NOT NULL,
    agent           text NOT NULL,
    submitted_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, hash, agent)
);

-- An agent's request that a human look at a manifest; it enables nothing by itself.
CREATE TABLE enable_requests (
    pos             bigserial PRIMARY KEY,
    strategy        text NOT NULL REFERENCES strategies (id),
    manifest        text NOT NULL REFERENCES manifests (hash),
    requested_by    text NOT NULL,
    requested_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER manifests_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON manifests
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();
CREATE TRIGGER code_bundles_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON code_bundles
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();
CREATE TRIGGER strategy_settings_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON strategy_settings
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();
CREATE TRIGGER submissions_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON submissions
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();
CREATE TRIGGER enable_requests_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON enable_requests
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();

REVOKE ALL ON manifests, code_bundles, strategy_settings, submissions, enable_requests FROM PUBLIC;
-- The control API appends and reads; the supervisor only reads what a passkey named.
GRANT SELECT, INSERT ON manifests, code_bundles, strategy_settings, submissions, enable_requests
    TO arb_control;
GRANT USAGE ON SEQUENCE enable_requests_pos_seq TO arb_control;
GRANT SELECT ON manifests, code_bundles, strategy_settings TO arb_supervisor;
-- An agent strategy's row is created with its owner; neither kind nor owner changes later.
GRANT INSERT (kind, agent) ON strategies TO arb_control;

-- Read-only keys of a manifest are stored per slot: okx_read:<slot>. A version 1 strategy
-- keeps its one okx_read key.
ALTER TABLE strategy_secrets DROP CONSTRAINT strategy_secrets_kind_check;
ALTER TABLE strategy_secrets ADD CONSTRAINT strategy_secrets_kind_check
    CHECK (kind IN ('okx_read', 'item_key') OR kind ~ '^okx_read:[a-z][a-z0-9-]{0,31}$');
-- The console shows which read slots hold a key: the control API sees that a row exists and
-- its fingerprint, never the sealed key.
GRANT SELECT (strategy, kind, public_info, updated_at) ON strategy_secrets TO arb_control;
