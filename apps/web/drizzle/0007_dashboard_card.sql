CREATE TABLE "web"."dashboard_card" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"card" jsonb NOT NULL,
	"submitted_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"shown_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	CONSTRAINT "dashboard_card_card" CHECK ("web"."dashboard_card"."card" ->> 'type' = 'dashboard_card' AND "web"."dashboard_card"."card" ->> 'id' = "web"."dashboard_card"."id" AND "web"."dashboard_card"."card" ->> 'source' = "web"."dashboard_card"."source")
);
--> statement-breakpoint
CREATE INDEX "dashboard_card_submitted_by_idx" ON "web"."dashboard_card" USING btree ("submitted_by");--> statement-breakpoint
-- Added by hand: the console's role stores a proposed card and marks it shown or removed.
GRANT SELECT, INSERT, UPDATE ON "web"."dashboard_card" TO arb_console;
