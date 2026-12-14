CREATE TABLE "command_requests" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"body" jsonb NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "command_requests_id_unique" UNIQUE("id"),
	CONSTRAINT "command_requests_strategy" CHECK ("command_requests"."body"->>'type' = 'command_request' AND "command_requests"."strategy" = "command_requests"."body"->>'strategy')
);
--> statement-breakpoint
-- #86: the engine keeps no limits and no trading state of its own; every order still waits for
-- a human's passkey here. Pause and close became commands a strategy answers, so a press of any
-- command is one signed request. Resumes are the signer's own from now on.
REVOKE ALL ON command_requests FROM PUBLIC;
--> statement-breakpoint
-- The console appends presses; the supervisor verifies and holds them, then hands them over.
GRANT SELECT, INSERT ON command_requests TO item_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE command_requests_pos_seq TO item_console;
--> statement-breakpoint
GRANT SELECT ON command_requests TO item_supervisor;
--> statement-breakpoint
CREATE TRIGGER command_requests_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON command_requests
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
ALTER TABLE resumes ADD CONSTRAINT resumes_signer_only CHECK (target = 'signer') NOT VALID;
--> statement-breakpoint
DROP POLICY supervisor_engine ON resumes;
--> statement-breakpoint
REVOKE SELECT ON resumes FROM item_supervisor;
--> statement-breakpoint
-- The pauses and limit changes humans signed stay, with their rows, as history: nothing new
-- lands in them. Who could read them still can; removing the data is a human's separate call.
REVOKE INSERT ON pause_requests, limit_changes FROM item_console;
--> statement-breakpoint
REVOKE USAGE ON SEQUENCE pause_requests_pos_seq, limit_changes_pos_seq FROM item_console;
