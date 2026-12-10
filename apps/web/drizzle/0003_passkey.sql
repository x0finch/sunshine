CREATE TABLE "web"."passkey" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp with time zone,
	"aaguid" text
);
--> statement-breakpoint
ALTER TABLE "web"."passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "web"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "web"."passkey" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "passkey_credential_id_idx" ON "web"."passkey" USING btree ("credential_id");--> statement-breakpoint
-- One human signs in, with one passkey: the first registration needs no session, so a second
-- one must be impossible, whatever the plugin's own checks.
CREATE UNIQUE INDEX "passkey_only_one" ON "web"."passkey" ((true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "web"."passkey" TO arb_console;
