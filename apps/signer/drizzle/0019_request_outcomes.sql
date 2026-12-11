CREATE TABLE "request_outcomes" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"request" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"writer" text NOT NULL,
	"outcome" text NOT NULL,
	"reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_outcomes_request_writer" UNIQUE("request","writer")
);
--> statement-breakpoint
ALTER TABLE request_outcomes ADD CONSTRAINT request_outcomes_shape
  CHECK (request ~ '^[0-9a-f]{64}$' AND writer IN ('signer', 'supervisor')
    AND outcome IN ('applied', 'refused', 'undone', 'expired')
    AND (reason IS NULL OR length(reason) <= 500));
--> statement-breakpoint
-- Each writer appends only its own outcomes.
CREATE FUNCTION request_outcomes_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (current_user = 'item_signer' AND NEW.writer <> 'signer')
    OR (current_user = 'item_supervisor' AND NEW.writer <> 'supervisor') THEN
    RAISE EXCEPTION 'request_outcomes: % may not write outcomes of %', current_user, NEW.writer;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER request_outcomes_writer BEFORE INSERT ON request_outcomes
  FOR EACH ROW EXECUTE FUNCTION request_outcomes_writer();
--> statement-breakpoint
REVOKE ALL ON request_outcomes FROM PUBLIC;
--> statement-breakpoint
-- The signer and the supervisor each append the outcome of a request they held; the console
-- reads them to show the human what became of a request. Display only.
GRANT SELECT, INSERT ON request_outcomes TO item_signer, item_supervisor;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE request_outcomes_pos_seq TO item_signer, item_supervisor;
--> statement-breakpoint
GRANT SELECT ON request_outcomes TO item_console;
--> statement-breakpoint
CREATE TRIGGER request_outcomes_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON request_outcomes
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
