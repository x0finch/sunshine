-- An item for an order request and that request's expiry or refusal, started together, must
-- never both succeed. The host's UPDATE locks the request row; the item's check now takes the
-- same lock, so whichever comes second waits, then sees what the first one committed: an item
-- reads the outcome, and the outcome's check (order_request_decided) finds the item.
CREATE OR REPLACE FUNCTION item_in_time() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  asked order_requests%ROWTYPE;
BEGIN
  SELECT * INTO asked FROM order_requests
    WHERE strategy = NEW.strategy AND request_id = NEW.body ->> 'request_id'
    FOR UPDATE;
  IF FOUND AND asked.outcome IS NOT NULL THEN
    RAISE EXCEPTION 'order request % was %', asked.request_id, asked.outcome;
  END IF;
  IF FOUND AND asked.requested_at <= now() - order_request_ttl() THEN
    RAISE EXCEPTION 'order request % expired before it was taken up', asked.request_id;
  END IF;
  RETURN NEW;
END
$$;
