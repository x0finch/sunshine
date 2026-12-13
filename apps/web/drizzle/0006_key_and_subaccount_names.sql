CREATE TABLE "web"."subaccount_name" (
	"uid" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"named_by" text NOT NULL,
	"named_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subaccount_name_uid" CHECK ("web"."subaccount_name"."uid" ~ '^[0-9]{1,32}$'),
	CONSTRAINT "subaccount_name_name" CHECK (char_length("web"."subaccount_name"."name") BETWEEN 1 AND 64)
);
--> statement-breakpoint
ALTER TABLE "web"."library_key_name" ALTER COLUMN "name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "web"."library_key_name" ALTER COLUMN "request" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "web"."subaccount_name" ADD CONSTRAINT "subaccount_name_named_by_user_id_fk" FOREIGN KEY ("named_by") REFERENCES "web"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Added by hand: the console's role names sub-accounts, renames them and forgets a name.
GRANT SELECT, INSERT, UPDATE, DELETE ON "web"."subaccount_name" TO arb_console;
