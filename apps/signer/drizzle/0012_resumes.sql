CREATE TABLE "resumes" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"target" text NOT NULL,
	"body" jsonb NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resumes_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "signer_status" (
	"one" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"state" text NOT NULL,
	"reason" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- A resume names one target, the same in its row and in the body the passkey signed.
ALTER TABLE resumes ADD CONSTRAINT resumes_target
  CHECK (target IN ('engine', 'signer') AND target = body->>'target');
--> statement-breakpoint
ALTER TABLE signer_status ADD CONSTRAINT signer_status_one CHECK (one);
--> statement-breakpoint
REVOKE ALL ON resumes, signer_status FROM PUBLIC;
--> statement-breakpoint
-- The console appends resumes; the supervisor reads the engine's, the signer its own.
GRANT SELECT, INSERT ON resumes TO item_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE resumes_pos_seq TO item_console;
--> statement-breakpoint
GRANT SELECT ON resumes TO item_supervisor, item_signer;
--> statement-breakpoint
ALTER TABLE resumes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY console_all ON resumes FOR ALL TO item_console USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY supervisor_engine ON resumes FOR SELECT TO item_supervisor
  USING (target = 'engine');
--> statement-breakpoint
CREATE POLICY signer_own ON resumes FOR SELECT TO item_signer USING (target = 'signer');
--> statement-breakpoint
CREATE TRIGGER resumes_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON resumes
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
-- Written by the signer only; the console reads it to know what to offer, nothing more.
GRANT SELECT, INSERT, UPDATE ON signer_status TO item_signer;
--> statement-breakpoint
GRANT SELECT ON signer_status TO item_console;
