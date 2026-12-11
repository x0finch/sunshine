-- The console shows whether a strategy's new positions are paused, to offer pause or resume
-- (#72). It reads the row only: the supervisor writes it after verifying a signed request, and
-- the console holds no write grant on strategy_pause or strategy_close_requests.
GRANT SELECT ON strategy_pause TO arb_console;
