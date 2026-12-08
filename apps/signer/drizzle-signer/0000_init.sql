CREATE TABLE "items" (
	"pos" bigint PRIMARY KEY NOT NULL,
	"id" char(64),
	"record" jsonb NOT NULL,
	"state" jsonb NOT NULL,
	"context" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meta" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"head_seq" bigint,
	"head_id" char(64),
	"tighten_only" text,
	"registration_pos" bigint DEFAULT 0 NOT NULL,
	"rebuild" jsonb,
	CONSTRAINT "meta_one_row" CHECK ("meta"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "nonces" (
	"strategy" text PRIMARY KEY NOT NULL,
	"next" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"body" jsonb NOT NULL,
	"signature" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "registry" (
	"strategy" text PRIMARY KEY NOT NULL,
	"public_key" text,
	"subaccount" text
);
--> statement-breakpoint
CREATE TABLE "vault_keys" (
	"subaccount" text PRIMARY KEY NOT NULL,
	"iv" text NOT NULL,
	"ct" text NOT NULL,
	"fingerprint" text NOT NULL,
	"request" char(64) NOT NULL,
	"stored_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vault_used" (
	"request" char(64) PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
