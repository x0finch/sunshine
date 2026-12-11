CREATE TABLE "web"."rejection" (
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"reason" text,
	"rejected_by" text NOT NULL,
	"rejected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rejection_kind_target_pk" PRIMARY KEY("kind","target"),
	CONSTRAINT "rejection_kind" CHECK ("web"."rejection"."kind" IN ('item', 'manifest')),
	CONSTRAINT "rejection_target" CHECK ("web"."rejection"."target" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "rejection_reason" CHECK (char_length("web"."rejection"."reason") BETWEEN 1 AND 500)
);
--> statement-breakpoint
ALTER TABLE "web"."rejection" ADD CONSTRAINT "rejection_rejected_by_user_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "web"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Added by hand: a rejection stands for good, for every role, the schema's owner included.
CREATE TRIGGER "rejection_append_only" BEFORE UPDATE OR DELETE OR TRUNCATE ON "web"."rejection"
    FOR EACH STATEMENT EXECUTE FUNCTION "web"."refuse_change"();
--> statement-breakpoint
GRANT SELECT, INSERT ON "web"."rejection" TO arb_console;
