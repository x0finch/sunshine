-- A figure whose course a strategy keeps, a minute to a row: every point said in that minute, as
-- `[[at, value], …]` in the order said. The engine sends a minute once it is over, so a figure is
-- written at most once a minute however often the engine calls; D1 counts every row written. Kept
-- for a week; of what is older, `metrics` has one an hour. Takes the place of `points`, which held a
-- row for every point and was never used outside a rehearsal.
DROP INDEX points_at;
DROP TABLE points;
CREATE TABLE pointMinutes (
  strategy TEXT NOT NULL,
  name TEXT NOT NULL,
  -- The first sixteen characters of the points' `at`: 2026-01-01T09:30.
  minute TEXT NOT NULL,
  points TEXT NOT NULL,
  PRIMARY KEY (strategy, name, minute)
) WITHOUT ROWID;
CREATE INDEX pointMinutesByMinute ON pointMinutes (minute);
