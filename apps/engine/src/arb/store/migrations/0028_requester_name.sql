-- The review notice names who asked by the name a human gave the agent on the console, as the
-- console's pages do; the supervisor cannot read the console's own schema, so the console
-- writes the name beside the request. Display text only: nothing decides by it.
ALTER TABLE enable_requests
    ADD COLUMN requester_name text CHECK (char_length(requester_name) BETWEEN 1 AND 64);
GRANT SELECT (requester_name) ON enable_requests TO arb_supervisor;
