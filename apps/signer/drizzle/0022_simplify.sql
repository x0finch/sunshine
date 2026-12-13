-- #77: no one-signature closes, no signer limits, no key bindings. A close is an ordinary item
-- approved one by one; the engine's risk gate holds a strategy's limits, so the supervisor reads
-- the limit changes and reports the values in force in the main database; a library key serves
-- the one strategy whose enable names it.
DROP TABLE "close_requests" CASCADE;--> statement-breakpoint
DROP TABLE "limits_in_force" CASCADE;--> statement-breakpoint
ALTER TABLE "library_status" DROP CONSTRAINT "library_status_bound";--> statement-breakpoint
ALTER TABLE "library_status" DROP COLUMN "bound_slot";--> statement-breakpoint
ALTER TABLE "library_status" ADD CONSTRAINT "library_status_bound" CHECK ("library_status"."state" NOT IN ('refused', 'removed') OR "library_status"."bound_strategy" IS NULL);--> statement-breakpoint
-- Changes of version 1 named the signer's limits; they stay in this append-only table, and the
-- supervisor refuses them. New rows name the risk gate's limits.
ALTER TABLE limit_changes DROP CONSTRAINT limit_changes_value;--> statement-breakpoint
ALTER TABLE limit_changes ADD CONSTRAINT limit_changes_value
  CHECK (body->>'limit' IN ('max_leverage', 'max_open_cycles_per_day', 'max_orders_per_day', 'max_sell_discount_to_mark', 'max_buy_premium_to_mark')
    AND body->>'value' ~ '^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$' AND length(body->>'value') <= 40) NOT VALID;--> statement-breakpoint
REVOKE SELECT ON limit_changes FROM item_signer;--> statement-breakpoint
GRANT SELECT ON limit_changes TO item_supervisor;--> statement-breakpoint
-- Only library adds and removes are delivered now. Rows of key requests and bindings still
-- waiting are left as they are; their recipients take them away.
ALTER TABLE key_requests DROP CONSTRAINT key_requests_route;--> statement-breakpoint
ALTER TABLE key_requests ADD CONSTRAINT key_requests_route CHECK (coalesce(
  body->>'type' = 'library_key' AND role = 'library' AND recipient IN ('signer', 'supervisor')
    AND recipient = body->>'recipient'
    AND (envelope IS NULL) = (coalesce(body->>'action', '') = 'remove'),
  false)) NOT VALID;
