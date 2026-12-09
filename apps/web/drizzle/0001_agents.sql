CREATE TABLE "web"."agent" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"scopes" jsonb NOT NULL,
	"token_days" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by" text,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "agent_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "web"."apikey" (
	"id" text PRIMARY KEY NOT NULL,
	"config_id" text DEFAULT 'default' NOT NULL,
	"name" text,
	"start" text,
	"reference_id" text NOT NULL,
	"prefix" text,
	"key" text NOT NULL,
	"refill_interval" integer,
	"refill_amount" integer,
	"last_refill_at" timestamp with time zone,
	"enabled" boolean DEFAULT true,
	"rate_limit_enabled" boolean DEFAULT true,
	"rate_limit_time_window" integer,
	"rate_limit_max" integer,
	"request_count" integer DEFAULT 0,
	"remaining" integer,
	"last_request" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"permissions" text,
	"metadata" text
);
--> statement-breakpoint
CREATE TABLE "web"."mcp_audit" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"agent" text NOT NULL,
	"token" text NOT NULL,
	"method" text NOT NULL,
	"tool" text,
	"summary" jsonb NOT NULL,
	"status" text NOT NULL,
	"detail" text
);
--> statement-breakpoint
ALTER TABLE "web"."agent" ADD CONSTRAINT "agent_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "web"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web"."agent" ADD CONSTRAINT "agent_revoked_by_user_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "web"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "apikey_key_idx" ON "web"."apikey" USING btree ("key");--> statement-breakpoint
CREATE INDEX "apikey_reference_id_idx" ON "web"."apikey" USING btree ("reference_id");--> statement-breakpoint
CREATE INDEX "apikey_config_id_idx" ON "web"."apikey" USING btree ("config_id");--> statement-breakpoint
CREATE INDEX "mcp_audit_agent_idx" ON "web"."mcp_audit" USING btree ("agent","pos");--> statement-breakpoint
-- Added by hand: the audit log is append-only for every role, the schema's owner included.
CREATE FUNCTION "web"."refuse_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
--> statement-breakpoint
CREATE TRIGGER "mcp_audit_append_only" BEFORE UPDATE OR DELETE OR TRUNCATE ON "web"."mcp_audit"
    FOR EACH STATEMENT EXECUTE FUNCTION "web"."refuse_change"();
