CREATE TABLE "close_requests" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"body" jsonb NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "close_requests_id_unique" UNIQUE("id")
);
--> statement-breakpoint
-- A close request names one strategy, the same in its row and in the body the passkey signed.
ALTER TABLE close_requests ADD CONSTRAINT close_requests_strategy
  CHECK (body->>'type' = 'close_request' AND strategy = body->>'strategy');
--> statement-breakpoint
REVOKE ALL ON close_requests FROM PUBLIC;
--> statement-breakpoint
-- The console appends close requests; the signer and the supervisor each verify and act on them.
GRANT SELECT, INSERT ON close_requests TO item_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE close_requests_pos_seq TO item_console;
--> statement-breakpoint
GRANT SELECT ON close_requests TO item_signer, item_supervisor;
--> statement-breakpoint
CREATE TRIGGER close_requests_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON close_requests
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
