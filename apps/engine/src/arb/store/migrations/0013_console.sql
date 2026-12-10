-- Decision D12 of epic #40: the console writes and reads its rows here itself, with its own
-- role, instead of through the engine's control API. Its own tables (sign-in, passkeys, agent
-- identities, the MCP audit log) are in its own schema, made by its own migrations
-- (apps/web/drizzle); nothing here touches that schema.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arb_console') THEN
        CREATE ROLE arb_console NOLOGIN;
    END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
    -- Another database on the same server made it at the same moment; roles are shared.
    NULL;
END
$$;

-- What the control API's role held and the console still needs: the strategy list, an agent
-- strategy's row created with its owner, and the append-only proposals.
GRANT SELECT ON strategies TO arb_console;
GRANT INSERT (id, subaccount, strategy_path, config_path, config, kind, agent)
    ON strategies TO arb_console;
GRANT SELECT, INSERT ON manifests, code_bundles, strategy_settings, submissions, enable_requests
    TO arb_console;
GRANT USAGE ON SEQUENCE enable_requests_pos_seq TO arb_console;
-- Which read slots hold a key, and its fingerprint; never the sealed key.
GRANT SELECT (strategy, kind, public_info, updated_at) ON strategy_secrets TO arb_console;
-- The account as each strategy's trusted process last read it, off the order path.
GRANT SELECT ON strategy_accounts TO arb_console;

-- The risk files of the engine's image, as the supervisor found them when it started: the
-- console checks a manifest's risk file against these and shows them to the human approving.
CREATE TABLE risk_files (
    name        text PRIMARY KEY CHECK (name ~ '^risk(\.[a-z0-9_-]{1,48})?\.yaml$'),
    text        text NOT NULL,
    hash        text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
    written_at  timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON risk_files FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON risk_files TO arb_supervisor;
GRANT SELECT ON risk_files TO arb_console;

-- The control API is gone, and its role with it. A role belongs to the whole server: when
-- another database still grants it something, it stays there, holding nothing here.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arb_control') THEN
        -- DROP OWNED needs the privileges of the role. A superuser has them; an owner that
        -- only created the role (Neon's) holds it with ADMIN, which lets it grant them itself.
        IF NOT pg_has_role(current_user, 'arb_control', 'USAGE') THEN
            EXECUTE format('GRANT arb_control TO %I', current_user);
        END IF;
        EXECUTE 'DROP OWNED BY arb_control';
        BEGIN
            DROP ROLE arb_control;
        EXCEPTION WHEN dependent_objects_still_exist THEN
            NULL;
        END;
    END IF;
END
$$;
