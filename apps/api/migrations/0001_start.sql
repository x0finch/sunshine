CREATE TABLE users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('owner', 'viewer')),
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  invite_hash TEXT UNIQUE,
  deadline TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX one_owner ON users (role) WHERE role = 'owner';

CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id),
  public_key TEXT NOT NULL,
  spki TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id),
  expires_at TEXT NOT NULL
);

CREATE TABLE challenges (
  challenge TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE,
  deadline TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE versions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  package TEXT NOT NULL,
  type TEXT NOT NULL,
  n INTEGER NOT NULL,
  hash TEXT NOT NULL,
  author TEXT NOT NULL,
  base TEXT NOT NULL,
  note TEXT NOT NULL,
  files TEXT NOT NULL,
  created_at TEXT NOT NULL,
  state TEXT NOT NULL,
  blocked TEXT NOT NULL DEFAULT '',
  dropped TEXT NOT NULL DEFAULT '[]',
  result REAL,
  rev INTEGER NOT NULL DEFAULT 0,
  UNIQUE (package, n),
  UNIQUE (package, hash)
);
CREATE INDEX versions_state ON versions (state);
CREATE TRIGGER versions_never_change BEFORE UPDATE OF id, package, type, n, hash, author, base, note, files ON versions
BEGIN
  SELECT RAISE(ABORT, 'a submitted version never changes');
END;

CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  request TEXT NOT NULL,
  assertion TEXT,
  sealed TEXT,
  state TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '',
  deadline TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX requests_state ON requests (state, deadline);

CREATE TABLE engine_link (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
INSERT INTO engine_link VALUES ('engine', 'offline', '');

-- What the engine reported last of each thing; a row is replaced only by a later report.
CREATE TABLE records (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  strategy TEXT,
  state TEXT,
  at TEXT,
  data TEXT NOT NULL,
  PRIMARY KEY (kind, id)
) WITHOUT ROWID;
CREATE INDEX records_state ON records (kind, state);
CREATE INDEX records_at ON records (kind, at);
CREATE INDEX records_strategy ON records (kind, strategy, at);

CREATE TABLE transitions (
  machine TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (machine, id, seq)
) WITHOUT ROWID;

CREATE TABLE metrics (
  strategy TEXT NOT NULL,
  name TEXT NOT NULL,
  at TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY (strategy, name, at)
) WITHOUT ROWID;

CREATE TABLE logs (
  rev INTEGER PRIMARY KEY,
  strategy TEXT NOT NULL,
  version TEXT NOT NULL,
  at TEXT NOT NULL,
  level TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX logs_strategy ON logs (strategy, rev);
