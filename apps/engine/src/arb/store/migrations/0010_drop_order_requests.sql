-- Decision D11 of epic #40: an order is one thing, the item in the item store. An agent
-- strategy's request is that item's first state: the item carries the request_id, and the
-- item store takes one item per strategy and request_id. Nothing reads or writes these two
-- tables any more, and the main database is off every strategy's order path again.
-- Dropping a table drops its triggers, its sequence and every grant on it (arb_control's
-- SELECT and INSERT here).
DROP TABLE order_events;
DROP TABLE order_requests;
DROP FUNCTION arb_control_queues_remote_only();
