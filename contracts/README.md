# Contracts

What the engine, the frontend and the phone must agree on. Each file says what it is in its own
`description`; this page holds only what no single file can.

## State machines

`machines/` holds one file per state machine (`schemas/machine.schema.json`). For an event, the
first transition that names the state and whose guard holds is taken; one without `to` stays where
it is; an event with no transition changes nothing and is logged. `label` is what the console
shows. `apps/engine/tests/test_machines.py` refuses a state nothing reaches, a dead end and a
transition that can never be taken.

## Encoding

- A hash is SHA-256 of a value's RFC 8785 (JCS) encoding: Python uses `rfc8785`, TypeScript
  `canonicalize`.
- The owner's approval is a WebAuthn assertion (P-256) whose challenge is the request's hash. The
  requests are in `packages/shared/src/requests.ts`; `apps/engine/src/engine/owner.py` checks them.
- What the phone seals for the engine: ephemeral ECDH on P-256, HKDF-SHA-256 with an empty salt
  and the text `sunshine signed request`, AES-256-GCM with the order's hash as additional data.
- Amounts are decimal strings, times are UTC in ISO 8601 with milliseconds.

## Packages

`schemas/package_manifest.schema.json` is written from `packages/shared/src/package.ts`:
`pnpm --filter @sunshine/shared schemas`.
