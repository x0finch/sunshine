// Stores a one-time link to register a passkey: the SHA-256 of a token the human made on their
// own computer, for one email of ALLOWED_EMAILS, valid for 30 minutes. Run by the workflow
// Enroll as the console schema's owner (`roles.py console-owner`); it never sees the token.
//
//   ENROLL_EMAIL=... ENROLL_TOKEN_SHA256=... ALLOWED_EMAILS=... CONSOLE_SCHEMA_OWNER_URL=... \
//     pnpm enroll:record
import pg from "pg";

const VALID_FOR_MINUTES = 30;

function refuse(reason: string): never {
  console.error(`enroll: ${reason}`);
  process.exit(1);
}

const email = (process.env.ENROLL_EMAIL ?? "").trim().toLowerCase();
const hash = (process.env.ENROLL_TOKEN_SHA256 ?? "").trim().toLowerCase();
const allowed = new Set(
  (process.env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);
const url = process.env.CONSOLE_SCHEMA_OWNER_URL;

if (!url) refuse("CONSOLE_SCHEMA_OWNER_URL is not set");
if (!allowed.has(email)) refuse("the email is not in ALLOWED_EMAILS; nothing was stored");
if (!/^[0-9a-f]{64}$/.test(hash)) {
  refuse("token_sha256 must be 64 hexadecimal characters; nothing was stored");
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const { rowCount } = await client.query(
    "INSERT INTO web.enrollments (hash, email, expires_at) " +
      `VALUES ($1, $2, now() + interval '${VALID_FOR_MINUTES} minutes') ON CONFLICT DO NOTHING`,
    [hash, email],
  );
  if (rowCount !== 1) refuse("this hash was used before; make a new token");
  console.log(`enroll: a link for ${email} is valid for ${VALID_FOR_MINUTES} minutes`);
} finally {
  await client.end();
}
