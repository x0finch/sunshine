CREATE TABLE "request_undos" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"request" char(64) NOT NULL,
	"undone_by" text NOT NULL,
	"undone_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_undos_request_unique" UNIQUE("request")
);
--> statement-breakpoint
ALTER TABLE request_undos ADD CONSTRAINT request_undos_shape
  CHECK (request ~ '^[0-9a-f]{64}$' AND undone_by <> '');
--> statement-breakpoint
REVOKE ALL ON request_undos FROM PUBLIC;
--> statement-breakpoint
-- An undo needs no signature: the console records one from its button, the signer one from its
-- Telegram button. The signer and the supervisor each read them while they hold a request.
GRANT SELECT, INSERT ON request_undos TO item_console, item_signer;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE request_undos_pos_seq TO item_console, item_signer;
--> statement-breakpoint
GRANT SELECT ON request_undos TO item_supervisor;
--> statement-breakpoint
CREATE TRIGGER request_undos_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON request_undos
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
