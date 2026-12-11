-- The console shows how each strategy's equity and trading state changed over time (issue #72,
-- phase 2). Every host's risk monitor already writes both on each sample and on each tightening;
-- the console reads them and never writes them.
GRANT SELECT ON equity_snapshots, risk_events TO arb_console;
