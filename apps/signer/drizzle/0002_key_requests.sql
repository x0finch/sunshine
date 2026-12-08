CREATE TABLE "key_requests" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"recipient" text NOT NULL,
	"role" text NOT NULL,
	"body" jsonb NOT NULL,
	"envelope" jsonb NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL
);
