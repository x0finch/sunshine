-- Trade keys as the administrator's passkey locked them. This side cannot open them.
CREATE TABLE locked_keys (
  id TEXT PRIMARY KEY,
  credential TEXT NOT NULL,
  iv TEXT NOT NULL,
  data TEXT NOT NULL
);
