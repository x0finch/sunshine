-- Messages to the owner. The engine hands them over once; sending them is this side's work.
CREATE TABLE notices (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  topic TEXT NOT NULL,
  asks INTEGER NOT NULL,
  text TEXT NOT NULL,
  about TEXT,
  state TEXT NOT NULL,
  at TEXT NOT NULL,
  due TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  tries INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notices_due ON notices (state, due);
CREATE INDEX notices_at ON notices (at);
-- The engine sent these itself.
INSERT INTO notices (id, topic, asks, text, state, at, due, count)
  SELECT id, data ->> '$.topic', data ->> '$.asks', data ->> '$.text',
    CASE WHEN state IN ('merged', 'failed') THEN state ELSE 'sent' END, at, at, data ->> '$.count'
  FROM records WHERE kind = 'notice' ORDER BY rev;
DELETE FROM records WHERE kind = 'notice';
