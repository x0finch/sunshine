-- Accounts are created without a login; a human sets each password (ALTER ROLE ... LOGIN
-- PASSWORD) so no secret passes through a migration or an agent.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'item_engine') THEN
    CREATE ROLE item_engine NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'item_signer') THEN
    CREATE ROLE item_signer NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON items, approvals, receipts FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON items, approvals TO item_engine;
--> statement-breakpoint
GRANT SELECT ON receipts TO item_engine;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE items_pos_seq, approvals_pos_seq TO item_engine;
--> statement-breakpoint
GRANT SELECT ON items, approvals, receipts TO item_signer;
--> statement-breakpoint
GRANT INSERT ON receipts TO item_signer;
--> statement-breakpoint
-- No account may rewrite history, the owner included, short of dropping this trigger, which
-- leaves a trace in the schema.
CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER items_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON items
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE TRIGGER approvals_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON approvals
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
CREATE TRIGGER receipts_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON receipts
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
-- Wakes the signer; it also polls, so a lost notification only delays.
CREATE FUNCTION notify_new() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify(TG_TABLE_NAME, '');
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER items_notify AFTER INSERT ON items
  FOR EACH STATEMENT EXECUTE FUNCTION notify_new();
--> statement-breakpoint
CREATE TRIGGER approvals_notify AFTER INSERT ON approvals
  FOR EACH STATEMENT EXECUTE FUNCTION notify_new();
--> statement-breakpoint
CREATE TRIGGER receipts_notify AFTER INSERT ON receipts
  FOR EACH STATEMENT EXECUTE FUNCTION notify_new();
