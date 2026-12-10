CREATE TABLE "web"."enrollments" (
	"hash" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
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
-- The console signs people in with their passkeys and updates a passkey's counter at each
-- sign-in. It only reads an enrollment link and marks it used: links are written by the
-- workflow Enroll as this schema's owner, so the console cannot make one for itself.
GRANT SELECT, INSERT, UPDATE ON "web"."passkey" TO arb_console;--> statement-breakpoint
GRANT SELECT ON "web"."enrollments" TO arb_console;--> statement-breakpoint
GRANT UPDATE ("used_at") ON "web"."enrollments" TO arb_console;
