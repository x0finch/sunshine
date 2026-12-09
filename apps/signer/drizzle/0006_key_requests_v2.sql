-- A version 2 key request has one row per slot of an approved manifest: `role` is the slot's
-- name and the recipient is the one its permission names. The recipient checks that against
-- the manifest itself; here only the two recipients are allowed. Version 1 keeps its routes.
ALTER TABLE key_requests DROP CONSTRAINT key_requests_route;
--> statement-breakpoint
ALTER TABLE key_requests ADD CONSTRAINT key_requests_route CHECK (
  CASE WHEN body->>'version' = '2'
    THEN recipient IN ('signer', 'supervisor') AND role ~ '^[a-z][a-z0-9-]{0,31}$'
    ELSE (role = 'trade' AND recipient = 'signer') OR (role = 'read' AND recipient = 'supervisor')
  END
);
