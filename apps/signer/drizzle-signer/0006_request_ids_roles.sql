-- The signer alone reads and writes the request ids it has seen, as for its other tables.
REVOKE ALL ON request_ids FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON request_ids TO signer_state;
