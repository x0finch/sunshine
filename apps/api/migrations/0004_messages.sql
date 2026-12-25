-- A message in its parts, as JSON; those from before have only `text`, with the address at its end.
ALTER TABLE notices ADD COLUMN message TEXT;
