-- Whether the engine is on its line now (machine engineLine). While it is, that it is there shows by
-- the line, and nothing writes down every ten seconds that it called.
CREATE TABLE engineLine (id TEXT PRIMARY KEY, state TEXT NOT NULL);
INSERT INTO engineLine VALUES ('engine', 'none');
