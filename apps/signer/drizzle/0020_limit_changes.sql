CREATE TABLE "limit_changes" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"body" jsonb NOT NULL,
	"credential_id" text,
	"authenticator_data" text,
	"client_data_json" text,
	"signature" text,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "limit_changes_id_unique" UNIQUE("id"),
	CONSTRAINT "limit_changes_shape" CHECK ("limit_changes"."body"->>'type' = 'limit_change' AND "limit_changes"."strategy" = "limit_changes"."body"->>'strategy' AND num_nulls("limit_changes"."credential_id", "limit_changes"."authenticator_data", "limit_changes"."client_data_json", "limit_changes"."signature") IN (0, 4))
);
--> statement-breakpoint
CREATE TABLE "limits_in_force" (
	"strategy" text NOT NULL,
	"limit" text NOT NULL,
	"manifest" char(64) NOT NULL,
	"value" text NOT NULL,
	"set_by" text NOT NULL,
	"request" char(64),
	"set_at" timestamp with time zone,
	CONSTRAINT "limits_in_force_strategy_limit_pk" PRIMARY KEY("strategy","limit"),
	CONSTRAINT "limits_in_force_shape" CHECK ("limits_in_force"."limit" IN ('max_size', 'price_band', 'max_orders_per_day', 'max_open_contracts', 'max_notional') AND "limits_in_force"."set_by" IN ('manifest', 'console', 'passkey') AND ("limits_in_force"."set_by" = 'manifest') = ("limits_in_force"."request" IS NULL) AND ("limits_in_force"."set_by" = 'manifest') = ("limits_in_force"."set_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE limit_changes ADD CONSTRAINT limit_changes_value
  CHECK (body->>'limit' IN ('max_size', 'price_band', 'max_orders_per_day', 'max_open_contracts', 'max_notional')
    AND body->>'value' ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' AND length(body->>'value') <= 40);
--> statement-breakpoint
REVOKE ALL ON limit_changes FROM PUBLIC;
--> statement-breakpoint
-- The console appends limit changes; only the signer reads them to act.
GRANT SELECT, INSERT ON limit_changes TO item_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE limit_changes_pos_seq TO item_console;
--> statement-breakpoint
GRANT SELECT ON limit_changes TO item_signer;
--> statement-breakpoint
CREATE TRIGGER limit_changes_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON limit_changes
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
REVOKE ALL ON limits_in_force FROM PUBLIC;
--> statement-breakpoint
-- The signer reports the values in force, replacing its own rows; the console only reads them.
GRANT SELECT, INSERT, UPDATE ON limits_in_force TO item_signer;
--> statement-breakpoint
GRANT SELECT ON limits_in_force TO item_console;
