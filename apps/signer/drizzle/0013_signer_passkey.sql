CREATE TABLE "signer_passkey" (
	"one" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"credential_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE signer_passkey ADD CONSTRAINT signer_passkey_one CHECK (one);
--> statement-breakpoint
REVOKE ALL ON signer_passkey FROM PUBLIC;
--> statement-breakpoint
-- Written by the signer only; the console shows it on its passkey page, nothing more.
GRANT SELECT, INSERT, UPDATE ON signer_passkey TO item_signer;
--> statement-breakpoint
GRANT SELECT ON signer_passkey TO item_console;
