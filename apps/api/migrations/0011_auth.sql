-- Who somebody is, is Better Auth's to say from here on: its tables for people, their sessions, their
-- passkeys and the credentials of agents and of the engine. What was kept before goes over to them
-- here, once, so that every passkey and every credential stands as it stood, and the tables there
-- were are dropped. Only the sessions do not go over: everybody signs in once more.
--
-- The Worker before this one does not run on what this leaves. Going back is by putting the database
-- back to where it stood before this was applied (D1's Time Travel; the release prints that point)
-- and releasing the commit before.
PRAGMA defer_foreign_keys = on;

CREATE TABLE user (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Nobody here has one: Better Auth asks for it, and it is made of the id.
  email TEXT NOT NULL UNIQUE,
  emailVerified INTEGER NOT NULL DEFAULT 0,
  image TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'viewer', 'engine')),
  state TEXT NOT NULL,
  inviteHash TEXT UNIQUE,
  deadline TEXT
);
CREATE UNIQUE INDEX user_one_owner ON user (role) WHERE role = 'owner';
INSERT INTO user (id, name, email, createdAt, updatedAt, role, state, inviteHash, deadline)
SELECT id, name, id || '@sunshine.invalid', CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER),
  CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER), role, state, inviteHash, deadline
FROM users;
-- The engine signs in too: with its credential, for a session of its own.
INSERT INTO user (id, name, email, createdAt, updatedAt, role, state)
VALUES ('engine', 'engine', 'engine@sunshine.invalid', unixepoch() * 1000, unixepoch() * 1000, 'engine', 'active');

CREATE TABLE session (
  id TEXT PRIMARY KEY,
  expiresAt INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  ipAddress TEXT,
  userAgent TEXT,
  userId TEXT NOT NULL REFERENCES user (id)
);
CREATE INDEX session_user ON session (userId);

-- Better Auth's, for ways of signing in that nobody has here.
CREATE TABLE account (
  id TEXT PRIMARY KEY,
  accountId TEXT NOT NULL,
  providerId TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES user (id),
  accessToken TEXT,
  refreshToken TEXT,
  idToken TEXT,
  accessTokenExpiresAt INTEGER,
  refreshTokenExpiresAt INTEGER,
  scope TEXT,
  password TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);

-- What is asked of a passkey and waits for its answer.
CREATE TABLE verification (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX verification_identifier ON verification (identifier);

CREATE TABLE passkey (
  id TEXT PRIMARY KEY,
  name TEXT,
  publicKey TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES user (id),
  credentialID TEXT NOT NULL UNIQUE,
  counter INTEGER NOT NULL,
  deviceType TEXT NOT NULL,
  backedUp INTEGER NOT NULL,
  transports TEXT,
  createdAt INTEGER,
  aaguid TEXT
);
CREATE INDEX passkey_user ON passkey (userId);
-- The key as Better Auth writes it: base64 with its padding, where it was base64url without. What
-- kind of device holds it nobody wrote down; nothing goes by it.
INSERT INTO passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt)
SELECT id, replace(replace(publicKey, '-', '+'), '_', '/') || substr('==', 1, (4 - length(publicKey) % 4) % 4),
  userId, id, 0, 'multiDevice', 1, '', CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER)
FROM passkeys;
CREATE TABLE apikey (
  id TEXT PRIMARY KEY,
  configId TEXT NOT NULL DEFAULT 'default',
  name TEXT,
  start TEXT,
  prefix TEXT,
  key TEXT NOT NULL,
  referenceId TEXT NOT NULL,
  refillInterval INTEGER,
  refillAmount INTEGER,
  lastRefillAt INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  rateLimitEnabled INTEGER NOT NULL DEFAULT 0,
  rateLimitTimeWindow INTEGER,
  rateLimitMax INTEGER,
  requestCount INTEGER NOT NULL DEFAULT 0,
  remaining INTEGER,
  lastRequest INTEGER,
  expiresAt INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  permissions TEXT,
  metadata TEXT
);
CREATE INDEX apikey_key ON apikey (key);
CREATE INDEX apikey_reference ON apikey (referenceId);
-- An agent's credential, kept as its SHA-256 in hexadecimal, is kept by Better Auth as the same hash
-- in base64url: three digits make two characters, and the last digit one. Only of an agent that
-- stands, and only where a hash is kept: what was written in its place when a credential was taken
-- away is none.
WITH RECURSIVE part (id, h, g, out) AS (
  SELECT id, credentialHash, 0, '' FROM agents
  WHERE state IN ('added', 'active') AND length(credentialHash) = 64
    AND credentialHash NOT GLOB '*[^0-9a-f]*'
  UNION ALL
  SELECT id, h, g + 1, out
    || substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
         ((instr('0123456789abcdef', substr(h, 3 * g + 1, 1)) - 1) * 256
        + (instr('0123456789abcdef', substr(h, 3 * g + 2, 1)) - 1) * 16
        + (instr('0123456789abcdef', substr(h, 3 * g + 3, 1)) - 1)) / 64 + 1, 1)
    || substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
         ((instr('0123456789abcdef', substr(h, 3 * g + 2, 1)) - 1) * 16
        + (instr('0123456789abcdef', substr(h, 3 * g + 3, 1)) - 1)) % 64 + 1, 1)
  FROM part WHERE g < 21
)
INSERT INTO apikey (id, name, key, referenceId, createdAt, updatedAt)
SELECT part.id, agents.name,
  out || substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
    (instr('0123456789abcdef', substr(h, 64, 1)) - 1) * 4 + 1, 1),
  part.id, CAST(unixepoch(agents.createdAt, 'subsec') * 1000 AS INTEGER),
  CAST(unixepoch(agents.createdAt, 'subsec') * 1000 AS INTEGER)
FROM part JOIN agents ON agents.id = part.id WHERE g = 21;

-- An agent keeps its name and how it stands; its credential is no longer here.
CREATE TABLE agents_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  deadline TEXT NOT NULL,
  createdAt TEXT NOT NULL
);
INSERT INTO agents_new SELECT id, name, state, deadline, createdAt FROM agents;
DROP TABLE agents;
ALTER TABLE agents_new RENAME TO agents;

DROP TABLE sessions;
DROP TABLE challenges;
DROP TABLE passkeys;
DROP TABLE users;
