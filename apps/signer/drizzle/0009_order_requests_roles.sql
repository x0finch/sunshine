-- Decision D12 of epic #40: the console writes what is only rows (approvals, registrations,
-- key requests, order requests) with its own account; the engine keeps writing items. A
-- remote strategy's order request is the order's first state; its host takes it up.

-- How long a request may wait for its host. A request older than this is never placed: the
-- host marks it expired, and the item store refuses an item for it.
CREATE FUNCTION order_request_ttl() RETURNS interval LANGUAGE sql IMMUTABLE
  AS $$ SELECT interval '15 seconds' $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'item_console') THEN
    CREATE ROLE item_console NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  -- Another database on the same server made it at the same moment; roles are shared.
  NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON order_requests FROM PUBLIC;
--> statement-breakpoint
-- The console shows items, their receipts and approvals, and reads what became of an order.
GRANT SELECT ON items, approvals, receipts, registrations, order_requests TO item_console;
--> statement-breakpoint
GRANT INSERT ON approvals, registrations, key_requests TO item_console;
--> statement-breakpoint
-- Not requested_at, outcome, detail or decided_at: the database's clock dates a request, and
-- only the strategy's host decides it.
GRANT INSERT (strategy, request_id, agent, body) ON order_requests TO item_console;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE approvals_pos_seq, registrations_pos_seq, key_requests_pos_seq,
  order_requests_pos_seq TO item_console;
--> statement-breakpoint
CREATE POLICY console_inserts ON key_requests FOR INSERT TO item_console WITH CHECK (true);
--> statement-breakpoint
-- The engine no longer relays what the console writes.
DROP POLICY engine_inserts ON key_requests;
--> statement-breakpoint
REVOKE INSERT ON approvals, registrations, key_requests FROM item_engine;
--> statement-breakpoint
REVOKE USAGE ON SEQUENCE approvals_pos_seq, registrations_pos_seq, key_requests_pos_seq
  FROM item_engine;
--> statement-breakpoint
GRANT SELECT ON order_requests TO item_engine;
--> statement-breakpoint
GRANT UPDATE (outcome, detail) ON order_requests TO item_engine;
--> statement-breakpoint
-- A request is decided once, by its host, and never after it became an item.
CREATE FUNCTION order_request_decided() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.pos, NEW.strategy, NEW.request_id, NEW.agent, NEW.body, NEW.requested_at)
     IS DISTINCT FROM (OLD.pos, OLD.strategy, OLD.request_id, OLD.agent, OLD.body, OLD.requested_at) THEN
    RAISE EXCEPTION 'an order request is never changed';
  END IF;
  IF OLD.outcome IS NOT NULL THEN
    RAISE EXCEPTION 'order request % was decided already', OLD.request_id;
  END IF;
  IF NEW.outcome IS NULL THEN
    RAISE EXCEPTION 'an order request is decided as refused or expired';
  END IF;
  IF EXISTS (SELECT 1 FROM items WHERE strategy = OLD.strategy AND request_id = OLD.request_id) THEN
    RAISE EXCEPTION 'order request % became an item', OLD.request_id;
  END IF;
  IF NEW.outcome = 'expired' AND OLD.requested_at > now() - order_request_ttl() THEN
    RAISE EXCEPTION 'order request % has not expired', OLD.request_id;
  END IF;
  NEW.decided_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER order_requests_decided BEFORE UPDATE ON order_requests
  FOR EACH ROW EXECUTE FUNCTION order_request_decided();
--> statement-breakpoint
CREATE TRIGGER order_requests_kept BEFORE DELETE OR TRUNCATE ON order_requests
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
--> statement-breakpoint
-- An item for a request that was decided, or that waited too long, is refused. A BEFORE
-- trigger does not see the generated request_id yet, so it reads the body.
CREATE FUNCTION item_in_time() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  asked order_requests%ROWTYPE;
BEGIN
  SELECT * INTO asked FROM order_requests
    WHERE strategy = NEW.strategy AND request_id = NEW.body ->> 'request_id';
  IF FOUND AND asked.outcome IS NOT NULL THEN
    RAISE EXCEPTION 'order request % was %', asked.request_id, asked.outcome;
  END IF;
  IF FOUND AND asked.requested_at <= now() - order_request_ttl() THEN
    RAISE EXCEPTION 'order request % expired before it was taken up', asked.request_id;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER items_in_time BEFORE INSERT ON items
  FOR EACH ROW EXECUTE FUNCTION item_in_time();
--> statement-breakpoint
-- Wakes the strategy's host; it also polls, so a lost notification only delays.
CREATE FUNCTION notify_order_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('order_requests', NEW.strategy);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER order_requests_notify AFTER INSERT ON order_requests
  FOR EACH ROW EXECUTE FUNCTION notify_order_request();
