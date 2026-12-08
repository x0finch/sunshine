CREATE TABLE "registrations" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"id" char(64) NOT NULL,
	"strategy" text NOT NULL,
	"body" jsonb NOT NULL,
	"credential_id" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"client_data_json" text NOT NULL,
	"signature" text NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registrations_id_unique" UNIQUE("id")
);
