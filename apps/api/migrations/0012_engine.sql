-- The engine keeps what it knows here, and only here: every thing that has a state, as it stands
-- now. It holds it in memory while it runs, sends each change with what it reports, and reads it
-- all back when it starts. Nothing of it is a secret: a key is in it as it was sealed for the
-- engine.
CREATE TABLE engineThings (
  machine TEXT NOT NULL,
  id TEXT NOT NULL,
  state TEXT NOT NULL,
  data TEXT NOT NULL,
  rev INTEGER NOT NULL,
  -- How many lines of its history there are: an engine that starts numbers the next from here.
  steps INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine, id)
) WITHOUT ROWID;

-- Which engine is the one. Each that starts is given the next number, and what any other says is
-- refused: it stops by itself. `importedAt`: when what an engine kept on its own disk came over;
-- null until then.
CREATE TABLE engineGeneration (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  importedAt TEXT
);
INSERT INTO engineGeneration VALUES ('engine', 0, NULL);

-- To which engine a request was handed, by its number; null while to none. An engine that is
-- handed one that was handed to an engine before it does not know whether that one acted on it.
ALTER TABLE requests ADD COLUMN handedTo INTEGER;

-- Every point of a figure whose course a strategy keeps, as the engine kept it, for a week: a
-- strategy reads its course from here. Of what is older, `metrics` has one an hour.
CREATE TABLE points (
  strategy TEXT NOT NULL,
  name TEXT NOT NULL,
  at TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY (strategy, name, at)
) WITHOUT ROWID;
CREATE INDEX points_at ON points (at);
