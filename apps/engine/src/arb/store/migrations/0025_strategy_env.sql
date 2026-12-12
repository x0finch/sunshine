-- Each strategy trades in the OKX environment the human chose in its passkey-signed enable
-- (registration.v2.schema.json `env`): demo trading or real funds, side by side on one engine.
-- Every strategy enabled before this ran while the whole engine was on demo, so existing rows
-- are demo. Only the supervisor sets it, when it applies an enable.
ALTER TABLE strategies
    ADD COLUMN env text NOT NULL DEFAULT 'demo' CHECK (env IN ('demo', 'live'));
GRANT UPDATE (env) ON strategies TO arb_supervisor;

-- The environment whose endpoint answered the supervisor's check of a library key
-- (library_status.schema.json `reported.env`). Null in a status written before it was asked;
-- the next check fills it. The console already reads every column of this table.
ALTER TABLE library_status
    ADD COLUMN env text CHECK (env IN ('demo', 'live')),
    ADD CONSTRAINT library_status_env_reported CHECK (env IS NULL OR uid IS NOT NULL);

-- The same for a key stored by key request version 2. Every one stored so far passed its check
-- at the demo endpoint, which a live key fails (50101), so it is a demo key.
ALTER TABLE strategy_secrets ADD COLUMN env text CHECK (env IN ('demo', 'live'));
UPDATE strategy_secrets SET env = 'demo' WHERE kind LIKE 'okx_read%';
