CREATE TABLE "pause_requests" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"body" jsonb NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pause_requests_id_unique" UNIQUE("id")
);
--> statement-breakpoint
-- A pause request names one strategy, the same in its row and in the body the passkey signed.
ALTER TABLE pause_requests ADD CONSTRAINT pause_requests_strategy
  CHECK (body->>'type' = 'pause_request' AND strategy = body->>'strategy');
--> statement-breakpoint
REVOKE ALL ON pause_requests FROM PUBLIC;
--> statement-breakpoint
-- The console appends pause requests; the supervisor verifies and acts on them.
GRANT SELECT, INSERT ON pause_requests TO item_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE pause_requests_pos_seq TO item_console;
--> statement-breakpoint
GRANT SELECT ON pause_requests TO item_supervisor;
--> statement-breakpoint
CREATE TRIGGER pause_requests_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON pause_requests
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
