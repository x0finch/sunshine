-- The owner's phones that take a push. Each made the key its pushes are signed with, which is good
-- for that phone and nothing else.
CREATE TABLE phones (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX phones_on ON phones (hash) WHERE state = 'on';

CREATE TABLE pushes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  notice TEXT NOT NULL,
  phone TEXT NOT NULL,
  state TEXT NOT NULL,
  due TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX pushes_due ON pushes (state, due);
