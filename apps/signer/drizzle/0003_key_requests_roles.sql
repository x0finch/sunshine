-- The supervisor on the engine machine reads its share of key requests; like the others it
-- starts without a login until a human sets its password.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'item_supervisor') THEN
    CREATE ROLE item_supervisor NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON key_requests FROM PUBLIC;
--> statement-breakpoint
GRANT INSERT ON key_requests TO item_engine;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE key_requests_pos_seq TO item_engine;
--> statement-breakpoint
GRANT SELECT, DELETE ON key_requests TO item_signer, item_supervisor;
--> statement-breakpoint
ALTER TABLE key_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE key_requests ADD CONSTRAINT key_requests_route CHECK (
  (role = 'trade' AND recipient = 'signer') OR (role = 'read' AND recipient = 'supervisor')
);
--> statement-breakpoint
CREATE POLICY engine_inserts ON key_requests FOR INSERT TO item_engine WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY signer_own ON key_requests FOR ALL TO item_signer
  USING (recipient = 'signer');
--> statement-breakpoint
CREATE POLICY supervisor_own ON key_requests FOR ALL TO item_supervisor
  USING (recipient = 'supervisor');
