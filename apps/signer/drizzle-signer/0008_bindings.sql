-- Key bindings (contracts/README.md, "Key library"): which library key fills each trade slot,
-- by a human's passkey-signed binding. A key the venue refused on a re-check keeps its sealed
-- copy, out of use, with the reason.
CREATE TABLE "bindings" (
	"strategy" text NOT NULL,
	"slot" text NOT NULL,
	"key_id" char(64) NOT NULL,
	"request" char(64) NOT NULL,
	"bound_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"ended" text,
	CONSTRAINT "bindings_strategy_slot_pk" PRIMARY KEY("strategy","slot"),
	CONSTRAINT "bindings_ended" CHECK (("bindings"."ended_at" IS NULL) = ("bindings"."ended" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "library_keys" DROP CONSTRAINT "library_keys_state";--> statement-breakpoint
ALTER TABLE "library_keys" DROP CONSTRAINT "library_keys_sealed";--> statement-breakpoint
ALTER TABLE "library_keys" ADD COLUMN "reason" text;--> statement-breakpoint
CREATE UNIQUE INDEX "bindings_one_slot_per_key" ON "bindings" USING btree ("key_id") WHERE "bindings"."ended_at" IS NULL;--> statement-breakpoint
ALTER TABLE "library_keys" ADD CONSTRAINT "library_keys_reason" CHECK ("library_keys"."state" <> 'venue_refused' OR "library_keys"."reason" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "library_keys" ADD CONSTRAINT "library_keys_state" CHECK ("library_keys"."state" IN ('stored', 'venue_refused', 'removed'));--> statement-breakpoint
ALTER TABLE "library_keys" ADD CONSTRAINT "library_keys_sealed" CHECK (("library_keys"."state" <> 'removed') = ("library_keys"."iv" IS NOT NULL AND "library_keys"."ct" IS NOT NULL) AND ("library_keys"."iv" IS NULL) = ("library_keys"."ct" IS NULL));
--> statement-breakpoint
-- As for its other tables, the signer alone reads and writes it.
REVOKE ALL ON bindings FROM PUBLIC;
--> statement-breakpoint
-- Never deleted: an ended binding keeps its row. Nor is a library key: a removal keeps its row
-- without the sealed copy. So the signer's role may not delete either (0007 granted it on
-- library_keys).
GRANT SELECT, INSERT, UPDATE ON bindings TO signer_state;
--> statement-breakpoint
REVOKE DELETE ON library_keys FROM signer_state;
