-- Order requests of agent strategies (contracts/schemas/order_request.schema.json) and what
-- became of each. A remote strategy's agent sends them through the control API; a hosted
-- strategy's code sends them to its warden, which records them here itself. The desk that
-- turns a request into an OrderIntent reads this before acting, so after a restart the same
-- request_id is answered with its first outcome and placed once, and a close or cancel finds
-- the open it names. Nothing here is changed or removed; what became of a request is the
-- list of its events.
CREATE TABLE order_requests (
    strategy        text NOT NULL REFERENCES strategies (id),
    request_id      text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
    body            jsonb NOT NULL,
    source          text NOT NULL CHECK (source IN ('hosted', 'remote')),
    agent           text,
    pos             bigserial UNIQUE,
    received_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (strategy, request_id)
);

-- placing: the desk took it up. submitted, refused, canceled: the desk's decision.
-- accepted, rejected, sent, working, filled, canceled, expired, voided: the signer's
-- receipts for the item it became (voided: the human undid the approval during the hold).
CREATE TABLE order_events (
    pos             bigserial PRIMARY KEY,
    strategy        text NOT NULL,
    request_id      text NOT NULL,
    status          text NOT NULL CHECK (status IN (
                        'placing', 'submitted', 'refused', 'canceled', 'accepted',
                        'rejected', 'sent', 'working', 'filled', 'expired', 'voided')),
    detail          text NOT NULL DEFAULT '',
    order_id        text,
    at              timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (strategy, request_id) REFERENCES order_requests (strategy, request_id)
);
CREATE INDEX order_events_request ON order_events (strategy, request_id, pos);
CREATE INDEX order_events_order ON order_events (order_id) WHERE order_id IS NOT NULL;

CREATE TRIGGER order_requests_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON order_requests
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();
CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON order_events
    FOR EACH STATEMENT EXECUTE FUNCTION arb_refuse_change();

-- The control API queues a remote strategy's requests and reads what became of them; it can
-- neither record a decision nor queue a request as the hosted code's.
CREATE OR REPLACE FUNCTION arb_control_queues_remote_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'arb_control' AND NEW.source <> 'remote' THEN
    RAISE EXCEPTION 'the control API queues remote order requests only';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER order_requests_control_remote BEFORE INSERT ON order_requests
    FOR EACH ROW EXECUTE FUNCTION arb_control_queues_remote_only();

REVOKE ALL ON order_requests, order_events FROM PUBLIC;
GRANT SELECT, INSERT ON order_requests TO arb_control;
GRANT USAGE ON SEQUENCE order_requests_pos_seq TO arb_control;
GRANT SELECT ON order_events TO arb_control;
