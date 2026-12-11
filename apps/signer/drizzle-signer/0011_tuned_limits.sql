CREATE TABLE "tuned_limits" (
	"strategy" text NOT NULL,
	"limit" text NOT NULL,
	"manifest" char(64) NOT NULL,
	"value" text NOT NULL,
	"set_by" text NOT NULL,
	"request" char(64) NOT NULL,
	"set_at" timestamp with time zone NOT NULL,
	CONSTRAINT "tuned_limits_strategy_limit_pk" PRIMARY KEY("strategy","limit"),
	CONSTRAINT "tuned_limits_set_by" CHECK ("tuned_limits"."set_by" IN ('console', 'passkey'))
);
--> statement-breakpoint
ALTER TABLE "meta" ADD COLUMN "limit_pos" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
REVOKE ALL ON tuned_limits FROM PUBLIC;
--> statement-breakpoint
-- A new enable or a disable drops a strategy's rows: the signer's role deletes them.
GRANT SELECT, INSERT, UPDATE, DELETE ON tuned_limits TO signer_state;
