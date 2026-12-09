CREATE TABLE "request_ids" (
	"strategy" text NOT NULL,
	"request_id" text NOT NULL,
	"item" char(64) NOT NULL,
	CONSTRAINT "request_ids_strategy_request_id_pk" PRIMARY KEY("strategy","request_id")
);
