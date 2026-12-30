-- Whether a version changes only what its strategy's page looks like, as the engine found it.
ALTER TABLE versions ADD COLUMN display INTEGER NOT NULL DEFAULT 0;
