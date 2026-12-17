-- Each report a hosted code's warden accepted, kept for 90 days: the dashboard draws a trend
-- from it. The warden appends and prunes its own rows; the console only reads. The latest
-- report stays in strategy_reports, which this table never replaces.
CREATE TABLE strategy_report_history (
    strategy  text NOT NULL REFERENCES strategies (id),
    made_at   timestamptz NOT NULL,
    report    jsonb NOT NULL,
    PRIMARY KEY (strategy, made_at)
);
REVOKE ALL ON strategy_report_history FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON strategy_report_history TO arb_strategy;
GRANT SELECT ON strategy_report_history TO arb_console;
