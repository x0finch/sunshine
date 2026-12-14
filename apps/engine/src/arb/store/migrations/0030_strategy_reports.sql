-- #92: a strategy reports itself (contracts/schemas/report.schema.json); the platform no
-- longer reads the venue to show a strategy's account. Its warden keeps the last good report
-- with when it was made, and beats here once a minute so the console knows it is alive. A
-- human's 刷新 on the run page asks for a new report; it moves nothing, so it needs no passkey.
CREATE TABLE strategy_reports (
    strategy          text PRIMARY KEY REFERENCES strategies (id),
    report            jsonb,
    made_at           timestamptz,
    beat_at           timestamptz,
    refresh_asked_at  timestamptz
);
REVOKE ALL ON strategy_reports FROM PUBLIC;
GRANT SELECT ON strategy_reports TO arb_strategy;
GRANT INSERT (strategy, report, made_at, beat_at) ON strategy_reports TO arb_strategy;
GRANT UPDATE (report, made_at, beat_at) ON strategy_reports TO arb_strategy;
GRANT SELECT ON strategy_reports TO arb_console;
GRANT INSERT (strategy, refresh_asked_at) ON strategy_reports TO arb_console;
GRANT UPDATE (refresh_asked_at) ON strategy_reports TO arb_console;

-- The account and equity curve a warden read for display stay, with their rows, as history:
-- nothing new lands in them. Whoever could read them still can.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON strategy_accounts, equity_snapshots FROM arb_strategy;
