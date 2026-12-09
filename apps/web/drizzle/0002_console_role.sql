-- Decision D12 of epic #40: the console's tables share the main database with the engine's,
-- in this schema, made and owned by the role that runs these migrations. The console works
-- as `arb_console`, which also holds the engine's grants for it (the engine's migration
-- 0013_console.sql). No engine role is granted anything in this schema.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arb_console') THEN
    CREATE ROLE arb_console NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON SCHEMA "web" FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA "web" TO arb_console;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "web"."user", "web"."session", "web"."account",
  "web"."verification", "web"."apikey", "web"."agent" TO arb_console;
--> statement-breakpoint
GRANT SELECT, INSERT ON "web"."mcp_audit" TO arb_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE "web"."mcp_audit_pos_seq" TO arb_console;
