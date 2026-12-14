-- A close-all asked of a strategy's warden ran only in that process's memory: a restart kept
-- the pause it came with and dropped the close, while the human had been told it started.
-- Set while the close runs and cleared when it is done; a restarted warden takes it up again.
ALTER TABLE strategy_pause ADD COLUMN closing_since timestamptz;

GRANT UPDATE (closing_since) ON strategy_pause TO arb_strategy;
