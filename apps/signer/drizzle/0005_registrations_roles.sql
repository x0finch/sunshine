-- Registrations are appended by the engine's control API and read by the signer and the
-- supervisor; nobody changes or removes one.
REVOKE ALL ON registrations FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON registrations TO item_engine;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE registrations_pos_seq TO item_engine;
--> statement-breakpoint
GRANT SELECT ON registrations TO item_signer, item_supervisor;
--> statement-breakpoint
CREATE TRIGGER registrations_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON registrations
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
