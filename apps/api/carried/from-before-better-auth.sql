-- What the Worker before Better Auth kept of people, passkeys and agents' credentials, carried over
-- to Better Auth's tables. The release runs it after the migrations, and once more when the new
-- Worker is deployed, until that Worker has taken over (`handovers`): the first time it brings
-- everything, and after that whatever the Worker of then did while it still served. Run twice it
-- changes nothing. Sessions are not carried: everybody signs in once more.
--
-- Once this Worker has taken over, nobody and no passkey is brought here any more: what is missing
-- from its tables then is missing on purpose, as a passkey taken away after a phone was lost. What
-- goes on being carried, for as long as the old tables stand, is what takes away and what cannot
-- bring anything back: whoever the Worker of then removed, should it have served again, a passkey
-- it took away, and the credential of an agent it added.

-- People: whoever is not there yet, and how each stands.
INSERT INTO user (id, name, email, createdAt, updatedAt, role, state, inviteHash, deadline)
SELECT id, name, id || '@sunshine.invalid', CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER),
  CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER), role, state, inviteHash, deadline
FROM users WHERE id NOT IN (SELECT id FROM user) AND NOT EXISTS (SELECT 1 FROM handovers WHERE id = 'better-auth');
UPDATE user SET state = (SELECT state FROM users WHERE users.id = user.id)
WHERE id IN (SELECT id FROM users)
  AND state != (SELECT state FROM users WHERE users.id = user.id) AND NOT EXISTS (SELECT 1 FROM handovers WHERE id = 'better-auth');
-- Whoever is removed or ran out there is so here, before this Worker took over and after: this
-- Worker writes there whenever it lets somebody in or removes them, so "gone there, standing here"
-- can only be the doing of the Worker of then.
UPDATE user SET state = (SELECT state FROM users WHERE users.id = user.id)
WHERE id IN (SELECT id FROM users WHERE state IN ('removed', 'expired'))
  AND state != (SELECT state FROM users WHERE users.id = user.id);
DELETE FROM session WHERE userId IN (SELECT id FROM user WHERE state != 'active');

-- Passkeys. The key as Better Auth writes it: base64 with its padding, where it was base64url
-- without. What kind of device holds it nobody wrote down; nothing goes by it.
INSERT INTO passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt)
SELECT id, replace(replace(publicKey, '-', '+'), '_', '/') || substr('==', 1, (4 - length(publicKey) % 4) % 4),
  userId, id, 0, 'multiDevice', 1, '', CAST(unixepoch(createdAt, 'subsec') * 1000 AS INTEGER)
FROM passkeys WHERE id NOT IN (SELECT credentialID FROM passkey) AND NOT EXISTS (SELECT 1 FROM handovers WHERE id = 'better-auth');

-- A passkey that was carried and is no longer there was taken away there, as after a phone was lost
-- while the Worker of then served: it is taken away here, with the sessions of whose it was. One
-- that was carried goes by its credential's own name; one Better Auth made has a name of its making,
-- and is never touched. This only takes away, and is done after this Worker took over too.
DELETE FROM session WHERE userId IN (
  SELECT userId FROM passkey WHERE id = credentialID AND id NOT IN (SELECT id FROM passkeys));
DELETE FROM passkey WHERE id = credentialID AND id NOT IN (SELECT id FROM passkeys);

-- An agent's credential, kept as its SHA-256 in hexadecimal, is kept by Better Auth as the same hash
-- in base64url: three digits make two characters, and the last digit one. Only of an agent that
-- stands, and only a hash: what this Worker or that one wrote in its place when the credential was
-- taken away, or made by Better Auth, is none. So this brings back nothing that was taken away, and
-- is done after this Worker took over too, for an agent the Worker of then added.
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
