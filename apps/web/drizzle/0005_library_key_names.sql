CREATE TABLE "web"."library_key_name" (
	"key_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"recipient" text NOT NULL,
	"request" text NOT NULL,
	"named_by" text NOT NULL,
	"named_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_key_name_key_id" CHECK ("web"."library_key_name"."key_id" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "library_key_name_request" CHECK ("web"."library_key_name"."request" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "library_key_name_recipient" CHECK ("web"."library_key_name"."recipient" IN ('signer', 'supervisor')),
	CONSTRAINT "library_key_name_name" CHECK (char_length("web"."library_key_name"."name") BETWEEN 1 AND 64)
);
--> statement-breakpoint
ALTER TABLE "web"."library_key_name" ADD CONSTRAINT "library_key_name_named_by_user_id_fk" FOREIGN KEY ("named_by") REFERENCES "web"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Added by hand: the console's role names keys and renames them on a later add of the same key.
GRANT SELECT, INSERT, UPDATE ON "web"."library_key_name" TO arb_console;
