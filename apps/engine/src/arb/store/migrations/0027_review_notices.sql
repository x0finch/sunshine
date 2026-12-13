-- An agent's request for review reaches the human on Telegram, sent by the supervisor: the
-- console holds no Telegram token (#72). The supervisor reads the requests and keeps how far it
-- has told the human in a one-row cursor, so a restart sends none of them again.
GRANT SELECT (pos, strategy, manifest, requested_by) ON enable_requests TO arb_supervisor;

CREATE TABLE review_notices (
    one         boolean PRIMARY KEY DEFAULT true CHECK (one),
    pos         bigint NOT NULL CHECK (pos >= 0),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
-- Requests made before this ran were already in front of the human: start after them.
INSERT INTO review_notices (pos) SELECT coalesce(max(pos), 0) FROM enable_requests;
REVOKE ALL ON review_notices FROM PUBLIC;
GRANT SELECT, UPDATE ON review_notices TO arb_supervisor;
