-- Who somebody is, is Better Auth's to say from here on: its tables for people, their sessions, their
-- passkeys and the credentials of agents and of the engine.
--
-- Nothing is taken away here, and nothing copied. The tables there were (users, passkeys, sessions,
-- challenges, and the hash of a credential in agents) stay as they are, so that the Worker before
-- this one goes on working until this one is deployed, and again should it have to be put back. What
-- they hold is carried over by ../carried/from-before-better-auth.sql with every release. Until
-- this Worker has taken over (`handovers`) that brings everything; after it, only what takes
-- something away and the credentials of agents, as that file says. A later migration drops them.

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

-- Whether this Worker has taken over from the one before it, which the release writes down once it
-- is deployed. Until then whoever and whatever passkey the old tables hold is brought here with
-- every release; from then on none is, for what is missing here then was taken away on purpose.
CREATE TABLE handovers (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
