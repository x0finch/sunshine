-- Whether the engine is on its line now. While it is, that it is there shows by the line, and nothing
-- writes down every ten seconds that it called.
ALTER TABLE engineLink ADD COLUMN linked INTEGER NOT NULL DEFAULT 0;
