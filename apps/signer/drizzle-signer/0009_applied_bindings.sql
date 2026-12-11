CREATE TABLE "applied_bindings" (
	"request" char(64) PRIMARY KEY NOT NULL,
	"applied_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
-- Every binding the signer applied, by id: a late row of one a newer binding replaced is not
-- refused. Written once and never changed.
REVOKE ALL ON applied_bindings FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON applied_bindings TO signer_state;
