-- Both holders take key library requests now: a library add or remove goes to the recipient its
-- body names, the signer or the supervisor. A key binding (contracts/schemas/
-- key_binding.schema.json) is delivered as a key request version 2 is: one row per slot it
-- names, `role` the slot, to the holder the console reads from the slot's permission, with no
-- envelope. Each holder checks every row against the approved manifest itself and decides a
-- binding's rows together. The console still only inserts.
ALTER TABLE key_requests DROP CONSTRAINT key_requests_route;
--> statement-breakpoint
ALTER TABLE key_requests ADD CONSTRAINT key_requests_route CHECK (coalesce(
  CASE
    WHEN body->>'type' = 'library_key'
      THEN role = 'library' AND recipient IN ('signer', 'supervisor')
        AND recipient = body->>'recipient'
        AND (envelope IS NULL) = (coalesce(body->>'action', '') = 'remove')
    WHEN body->>'type' = 'key_binding'
      THEN recipient IN ('signer', 'supervisor') AND role ~ '^[a-z][a-z0-9-]{0,31}$'
        AND envelope IS NULL AND jsonb_typeof(body->'keys') = 'object' AND body->'keys' ? role
    WHEN body->>'version' = '2'
      THEN recipient IN ('signer', 'supervisor') AND role ~ '^[a-z][a-z0-9-]{0,31}$'
        AND envelope IS NOT NULL
    ELSE ((role = 'trade' AND recipient = 'signer') OR (role = 'read' AND recipient = 'supervisor'))
      AND envelope IS NOT NULL
  END, false)
);
