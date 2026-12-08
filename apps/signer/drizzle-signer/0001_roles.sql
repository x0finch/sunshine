-- The signer's own database. One account, created without a login; a human sets its password
-- (ALTER ROLE signer_state LOGIN PASSWORD ...) so no secret passes through a migration or an
-- agent. No other account, the item store's included, is granted anything here.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signer_state') THEN
    CREATE ROLE signer_state NOLOGIN;
  END IF;
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO signer_state', current_database());
END
$$;
--> statement-breakpoint
REVOKE ALL ON SCHEMA public FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO signer_state;
--> statement-breakpoint
REVOKE ALL ON meta, nonces, registry, items, outbox, vault_keys, vault_used FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE
  ON meta, nonces, registry, items, outbox, vault_keys, vault_used TO signer_state;
