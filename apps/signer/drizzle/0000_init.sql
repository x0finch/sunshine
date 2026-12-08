CREATE TABLE "approvals" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"item" char(64) NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "items" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"nonce" bigint NOT NULL,
	"body" jsonb NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "items_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"body" jsonb NOT NULL,
	"signature" text NOT NULL,
	"written_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipts_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE INDEX "approvals_item" ON "approvals" USING btree ("item");--> statement-breakpoint
CREATE INDEX "items_strategy_nonce" ON "items" USING btree ("strategy","nonce");