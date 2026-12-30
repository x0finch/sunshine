-- Drafts wait side by side, and the one the owner approves is a version from then on.
-- Which version it is, counted among those approved; the engine says it, and null is a draft.
ALTER TABLE versions ADD COLUMN release INTEGER;
-- A draft was closed when a newer one came in. That state is no more, and what it closed is
-- forgotten as a draft is that was passed over.
DELETE FROM transitions WHERE machine = 'packageVersion'
  AND id IN (SELECT id FROM versions WHERE state = 'closed');
DELETE FROM versions WHERE state = 'closed';
