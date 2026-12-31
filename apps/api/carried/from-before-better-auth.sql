-- What the Worker before Better Auth kept of people, passkeys and agents' credentials, carried over
-- to Better Auth's tables. Run after the migrations with every release, for as long as the old tables
-- stand: the first time it brings everything, and after that whatever that Worker did while it
-- served again. Run twice it changes nothing. Sessions are not carried: everybody signs in once more.
--
-- Of what is in both, the old tables are never behind: this Worker writes there too when somebody is
-- let in or removed (state.ts).

-- People: whoever is not there yet, and how each stands.
INSERT INTO user (id, name, email, createdAt, updatedAt, role, state, inviteHash, deadline)
SELECT id, name, id || '@sunshine.invalid', CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER),
  CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER), role, state, inviteHash, deadline
FROM users WHERE id NOT IN (SELECT id FROM user);
UPDATE user SET state = (SELECT state FROM users WHERE users.id = user.id)
WHERE id IN (SELECT id FROM users)
  AND state != (SELECT state FROM users WHERE users.id = user.id);
DELETE FROM session WHERE userId IN (SELECT id FROM user WHERE state != 'active');

-- Passkeys. The key as Better Auth writes it: base64 with its padding, where it was base64url
-- without. What kind of device holds it nobody wrote down; nothing goes by it.
INSERT INTO passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt)
SELECT id, replace(replace(publicKey, '-', '+'), '_', '/') || substr('==', 1, (4 - length(publicKey) % 4) % 4),
  userId, id, 0, 'multiDevice', 1, '', CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER)
FROM passkeys WHERE id NOT IN (SELECT credentialID FROM passkey);

-- An agent's credential, kept as its SHA-256 in hexadecimal, is kept by Better Auth as the same hash
-- in base64url: three digits make two characters, and the last digit one. Only of an agent that
-- stands, and only a hash: what this Worker or that one wrote in its place when the credential was
-- taken away, or made by Better Auth, is none.
WITH RECURSIVE part (id, h, g, out) AS (
  SELECT id, credentialHash, 0, '' FROM agents
  WHERE state IN ('added', 'active') AND length(credentialHash) = 64
    AND credentialHash NOT GLOB '*[^0-9a-f]*' AND id NOT IN (SELECT id FROM apikey)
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
-- And of an agent that stands no more, none is kept.
DELETE FROM apikey
WHERE referenceId IN (SELECT id FROM agents WHERE state NOT IN ('added', 'active'));
