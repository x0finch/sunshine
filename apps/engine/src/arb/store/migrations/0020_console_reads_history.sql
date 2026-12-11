-- The console shows how each strategy's equity changed over time (issue #72, phase 2). Every
-- host's risk monitor already writes a snapshot on each sample; the console reads them and never
-- writes them.
GRANT SELECT ON equity_snapshots TO arb_console;
