CREATE TABLE "library_keys" (
	"key_id" char(64) PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"iv" text,
	"ct" text,
	"request" char(64) NOT NULL,
	"reported" jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "library_keys_state" CHECK ("library_keys"."state" IN ('stored', 'removed')),
	CONSTRAINT "library_keys_sealed" CHECK (("library_keys"."state" = 'stored') = ("library_keys"."iv" IS NOT NULL AND "library_keys"."ct" IS NOT NULL) AND ("library_keys"."iv" IS NULL) = ("library_keys"."ct" IS NULL))
);
--> statement-breakpoint
-- As for its other tables, the signer alone reads and writes it.
REVOKE ALL ON library_keys FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON library_keys TO signer_state;
