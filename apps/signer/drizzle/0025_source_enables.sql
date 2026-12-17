CREATE TABLE "source_enables" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"body" jsonb NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_enables_id_unique" UNIQUE("id"),
	CONSTRAINT "source_enables_strategy" CHECK ("source_enables"."body"->>'type' = 'source_enable' AND "source_enables"."strategy" = "source_enables"."body"->>'strategy')
);
--> statement-breakpoint
-- A data source places no order, so the signing machine takes no part in enabling one: the
-- supervisor verifies the passkey and holds the request, as it does a command press.
-- Written by hand: the console, its only writer, describes the table
-- (apps/web/src/lib/server/tables.ts), so this migration's snapshot is the one before it.
REVOKE ALL ON source_enables FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON source_enables TO item_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE source_enables_pos_seq TO item_console;
--> statement-breakpoint
GRANT SELECT ON source_enables TO item_supervisor;
--> statement-breakpoint
CREATE TRIGGER source_enables_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON source_enables
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
