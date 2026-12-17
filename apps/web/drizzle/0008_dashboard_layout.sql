CREATE TABLE "web"."dashboard_layout" (
	"user_id" text NOT NULL,
	"breakpoint" text NOT NULL,
	"items" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dashboard_layout_user_id_breakpoint_pk" PRIMARY KEY("user_id","breakpoint"),
	CONSTRAINT "dashboard_layout_breakpoint" CHECK ("web"."dashboard_layout"."breakpoint" IN ('lg', 'md')),
	CONSTRAINT "dashboard_layout_items" CHECK (jsonb_typeof("web"."dashboard_layout"."items") = 'array')
);
--> statement-breakpoint
ALTER TABLE "web"."dashboard_layout" ADD CONSTRAINT "dashboard_layout_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "web"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Added by hand: the console's role keeps a human's layout and clears it on 恢复默认布局.
GRANT SELECT, INSERT, UPDATE, DELETE ON "web"."dashboard_layout" TO arb_console;
