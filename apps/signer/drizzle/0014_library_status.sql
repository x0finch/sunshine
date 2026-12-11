CREATE TABLE "library_status" (
	"key_id" char(64) PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"venue" text NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"checked_at" timestamp with time zone NOT NULL,
	"request" char(64) NOT NULL,
	"uid" text,
	"is_main" boolean,
	"perm" text[],
	"ip" text[],
	"okx_label" text,
	"acct_type" text,
	"bound_strategy" text,
	"bound_slot" text,
	CONSTRAINT "library_status_holder" CHECK ("library_status"."holder" = 'signer' AND "library_status"."venue" = 'okx'),
	CONSTRAINT "library_status_state" CHECK ("library_status"."state" IN ('stored', 'refused', 'venue_refused', 'removed')),
	CONSTRAINT "library_status_reported" CHECK (num_nulls("library_status"."uid", "library_status"."is_main", "library_status"."perm", "library_status"."ip", "library_status"."okx_label", "library_status"."acct_type") IN (0, 6)),
	CONSTRAINT "library_status_stored" CHECK ("library_status"."state" <> 'stored' OR "library_status"."is_main" IS NOT DISTINCT FROM false),
	CONSTRAINT "library_status_reason" CHECK ("library_status"."state" NOT IN ('refused', 'venue_refused') OR "library_status"."reason" IS NOT NULL),
	CONSTRAINT "library_status_bound" CHECK (num_nulls("library_status"."bound_strategy", "library_status"."bound_slot") IN (0, 2) AND ("library_status"."state" NOT IN ('refused', 'removed') OR "library_status"."bound_strategy" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "key_requests" ALTER COLUMN "envelope" DROP NOT NULL;--> statement-breakpoint
-- A key library add or remove (contracts/schemas/library_key.schema.json) is one row with
-- `role` 'library', routed to the recipient its body names; only a remove has no envelope.
-- Only the signer takes them for now: the supervisor does not yet. Key requests of versions 1
-- and 2 keep their routes and their envelopes. The recipient checks everything again itself.
ALTER TABLE key_requests DROP CONSTRAINT key_requests_route;
--> statement-breakpoint
ALTER TABLE key_requests ADD CONSTRAINT key_requests_route CHECK (coalesce(
  CASE
    WHEN body->>'type' = 'library_key'
      THEN role = 'library' AND recipient = 'signer' AND recipient = body->>'recipient'
        AND (envelope IS NULL) = (coalesce(body->>'action', '') = 'remove')
    WHEN body->>'version' = '2'
      THEN recipient IN ('signer', 'supervisor') AND role ~ '^[a-z][a-z0-9-]{0,31}$'
        AND envelope IS NOT NULL
    ELSE ((role = 'trade' AND recipient = 'signer') OR (role = 'read' AND recipient = 'supervisor'))
      AND envelope IS NOT NULL
  END, false)
);
--> statement-breakpoint
REVOKE ALL ON library_status FROM PUBLIC;
--> statement-breakpoint
-- Written by the signer only; the console reads it to show the library, nothing more.
GRANT SELECT, INSERT, UPDATE ON library_status TO item_signer;
--> statement-breakpoint
GRANT SELECT ON library_status TO item_console;
