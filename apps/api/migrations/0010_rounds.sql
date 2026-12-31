-- A draft is called by the version it would be and which draft of that one it is; the engine says
-- both, and they are null for a version.
ALTER TABLE versions ADD COLUMN draftOf INTEGER;
ALTER TABLE versions ADD COLUMN draftNth INTEGER;
