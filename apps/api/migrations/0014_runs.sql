-- Each call into a strategy as the engine kept it, for thirty days: why it came, how long it took,
-- how it ended, its last word, and its steps as JSON (`[step, …]`, with `left` of them not kept). A
-- list reads a page of them, the newest first, without their steps; one opened reads its steps.
CREATE TABLE runs (
  rev INTEGER PRIMARY KEY,
  strategy TEXT NOT NULL,
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  at TEXT NOT NULL,
  took INTEGER NOT NULL,
  end TEXT NOT NULL,
  last TEXT NOT NULL,
  steps TEXT NOT NULL,
  left INTEGER NOT NULL
);
CREATE INDEX runsByStrategy ON runs (strategy, rev);
