-- A strategy only marks a close request taken (`store/warden_tables.py`): it may not rewrite
-- who asked or which signed request it names, which the signer matches its orders against
-- (#72, one signature closes).
REVOKE UPDATE ON strategy_close_requests FROM arb_strategy;
GRANT UPDATE (taken_at) ON strategy_close_requests TO arb_strategy;
