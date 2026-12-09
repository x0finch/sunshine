CREATE TABLE "order_requests" (
	"pos" bigserial PRIMARY KEY NOT NULL,
	"strategy" text NOT NULL,
	"request_id" text NOT NULL,
	"agent" text NOT NULL,
	"body" jsonb NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text,
	"detail" text,
	"decided_at" timestamp with time zone,
	CONSTRAINT "order_requests_outcome" CHECK ("order_requests"."outcome" IN ('refused', 'expired')),
	CONSTRAINT "order_requests_request_id" CHECK ("order_requests"."request_id" ~ '^[A-Za-z0-9_-]{8,64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "order_requests_strategy_request_id" ON "order_requests" USING btree ("strategy","request_id");--> statement-breakpoint
CREATE INDEX "order_requests_waiting" ON "order_requests" USING btree ("strategy","pos") WHERE "order_requests"."outcome" IS NULL;