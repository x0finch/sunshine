// Writes contracts/vectors/library_key.json and key_binding.json. Library key adds are sealed to
// the test keys library_key.json already holds (those of key_intake.v2.json when it holds none);
// an envelope the file already holds for a case is kept while it still opens to that case's
// key, so a rerun changes only what a schema or a case changed. Bindings name the hosted
// manifest of manifest.json. Run after scripts/make_manifest_vectors.py in apps/engine, then
// `pnpm exec vp fmt contracts` from the root; review the diff.
import { createPublicKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { bodyHash } from "../src/codec.ts";
import { keyId } from "../src/contracts.ts";
import {
  envelopeHash,
  intakeKeyFromBase64,
  openEnvelope,
  sealEnvelope,
  type ApiKey,
  type Envelope,
  type Recipient,
} from "../src/intake.ts";

type Json = Record<string, any>;

const dir = new URL("../../../contracts/vectors/", import.meta.url);
const read = (name: string): Json | null => {
  try {
    return JSON.parse(readFileSync(new URL(name, dir), "utf8"));
  } catch {
    return null;
  }
};
const write = (name: string, doc: Json) =>
  writeFileSync(new URL(name, dir), `${JSON.stringify(doc, null, 2)}\n`);

const held = read("library_key.json");
const privateKeys: Record<Recipient, string> = (held ?? read("key_intake.v2.json")!)
  .private_keys_pkcs8;
const spki = (r: Recipient) =>
  createPublicKey(intakeKeyFromBase64(privateKeys[r]))
    .export({ format: "der", type: "spki" })
    .toString("base64");

// Test values only: no venue knows these keys.
const TRADE: ApiKey = {
  apiKey: "test-library-trade-key",
  secret: "test-library-trade-secret",
  passphrase: "test-pass-1",
};
const READ: ApiKey = {
  apiKey: "test-library-read-key",
  secret: "test-library-read-secret",
  passphrase: "test-pass-2",
};
const OTHER: ApiKey = {
  apiKey: "test-library-other-key",
  secret: "test-library-other-secret",
  passphrase: "test-pass-3",
};

const heldEnvelopes = new Map<string, Envelope>();
for (const c of [...(held?.valid ?? []), ...(held?.invalid ?? []), ...(held?.opened ?? [])]) {
  const e = (c.request ?? c.record)?.envelope;
  if (e) heldEnvelopes.set(c.name, e);
}

/** The envelope the file holds for this case if it opens to `key`, else a fresh one. */
function envelope(name: string, key: ApiKey, recipient: Recipient): Envelope {
  const old = heldEnvelopes.get(name);
  if (old?.recipient === recipient) {
    try {
      const opened = openEnvelope(old, intakeKeyFromBase64(privateKeys[recipient]), recipient);
      if (bodyHash({ ...opened }) === bodyHash({ ...key })) return old;
    } catch {
      // Sealed to a key the file no longer holds: seal again.
    }
  }
  return sealEnvelope(key, recipient, spki(recipient));
}

function add(name: string, key: ApiKey, recipient: Recipient, named: ApiKey = key) {
  const e = envelope(name, key, recipient);
  const body = {
    version: 1,
    type: "library_key",
    action: "add",
    venue: "okx",
    key_id: keyId(named.apiKey),
    recipient,
    envelope: envelopeHash(e),
    nonce: "0123456789abcdef0123456789abcdef",
    expires_at: "2026-12-09T09:10:00Z",
  };
  return { id: bodyHash(body), body, envelope: e };
}

const rec = (body: Json, extra: Json = {}) => ({ id: bodyHash(body), body, ...extra });
const without = (o: Json, k: string) =>
  Object.fromEntries(Object.entries(o).filter(([n]) => n !== k));
const invalid = (name: string, record: unknown, by: "schema" | "code" = "schema") => ({
  name,
  by,
  record,
});

const trade = add("add a trade key, sealed to the signer", TRADE, "signer");
const readOnly = add("add a read-only key, sealed to the supervisor", READ, "supervisor");
const remove = {
  version: 1,
  type: "library_key",
  action: "remove",
  key_id: keyId(TRADE.apiKey),
  recipient: "signer",
  nonce: "fedcba9876543210fedcba9876543210",
  expires_at: "2026-12-09T09:20:00Z",
};
const otherEnvelope = envelope("an envelope other than the one the body names", OTHER, "signer");
const mismatch = add(
  "an envelope holding another API key than the id names",
  OTHER,
  "signer",
  TRADE,
);

write("library_key.json", {
  description:
    "Library key requests (contracts/schemas/library_key.schema.json): the passkey signs the id. An add's key_id is the SHA-256 of the API key in its envelope; `opened` is what the recipient's test key opens the envelope to.",
  note: "Test keys only: these private keys open the envelopes, and no venue knows the API keys in them.",
  private_keys_pkcs8: privateKeys,
  key_ids: [TRADE, READ].map((k) => ({ api_key: k.apiKey, key_id: keyId(k.apiKey) })),
  valid: [
    { name: "add a trade key, sealed to the signer", request: trade, opened: TRADE },
    { name: "add a read-only key, sealed to the supervisor", request: readOnly, opened: READ },
    { name: "remove the trade key from the signer", request: rec(remove) },
  ],
  invalid: [
    invalid(
      "a recipient other than the signer or the supervisor",
      rec({ ...trade.body, recipient: "engine" }, { envelope: trade.envelope }),
    ),
    invalid("an add without its envelope", rec(trade.body)),
    invalid("a remove carrying an envelope", rec(remove, { envelope: trade.envelope })),
    invalid(
      "an add naming a strategy: a library key belongs to none",
      rec({ ...trade.body, strategy: "SmaStrike-002" }, { envelope: trade.envelope }),
    ),
    invalid(
      "an add naming a slot",
      rec({ ...trade.body, slot: "main-trade" }, { envelope: trade.envelope }),
    ),
    invalid("the key in clear beside the envelope", { ...trade, plaintext: TRADE }),
    invalid(
      "a key id in capitals",
      rec({ ...trade.body, key_id: trade.body.key_id.toUpperCase() }, { envelope: trade.envelope }),
    ),
    invalid(
      "a venue other than okx",
      rec({ ...trade.body, venue: "binance" }, { envelope: trade.envelope }),
    ),
    invalid(
      "an add without a key id",
      rec(without(trade.body, "key_id"), { envelope: trade.envelope }),
    ),
    invalid("a remove without its recipient", rec(without(remove, "recipient"))),
    invalid("version 2", rec({ ...remove, version: 2 })),
    invalid("an id that is not the body's hash", { ...trade, id: "00".repeat(32) }, "code"),
    invalid(
      "an envelope other than the one the body names",
      { ...trade, envelope: otherEnvelope },
      "code",
    ),
    invalid(
      "addressed to the signer, sealed to the supervisor",
      rec(
        { ...trade.body, envelope: envelopeHash(readOnly.envelope) },
        { envelope: readOnly.envelope },
      ),
      "code",
    ),
  ],
  // Well formed as a record; refused by the recipient once the envelope is open.
  opened: [
    {
      name: "an envelope holding another API key than the id names",
      by: "opened",
      request: mismatch,
      opened: OTHER,
      problem: "key_id: not the hash of the API key in the envelope",
    },
  ],
});

// Key bindings point the hosted manifest's slots (manifest.json) at the keys above.
const hosted = read("manifest.json")!.valid[0] as { manifest: Json; hash: string };
const manifest = hosted.manifest;
const binding = {
  version: 1,
  type: "key_binding",
  strategy: manifest.id,
  subaccount: manifest.subaccount,
  subaccount_uid: manifest.subaccount_uid,
  manifest: hosted.hash,
  keys: { "main-trade": keyId(TRADE.apiKey), "main-read": keyId(READ.apiKey) },
  nonce: "00112233445566778899aabbccddeeff",
  expires_at: "2026-12-09T09:10:00Z",
};
const tradeOnly = { ...binding, keys: { "main-trade": keyId(TRADE.apiKey) } };
const heldCase = (name: string, body: Json, problem: string | null) => ({
  name,
  by: "held",
  manifest,
  binding: rec(body),
  problem,
});

write("key_binding.json", {
  description:
    "Key bindings (contracts/schemas/key_binding.schema.json): the passkey signs the id. They bind the slots of the hosted manifest in manifest.json to the library keys of library_key.json.",
  valid: [
    { name: "both slots", binding: rec(binding) },
    { name: "the trade slot alone", binding: rec(tradeOnly) },
  ],
  invalid: [
    invalid("no slot", rec({ ...binding, keys: {} })),
    invalid(
      "a key id that is not a hash",
      rec({ ...binding, keys: { "main-trade": "test-library-trade-key" } }),
    ),
    invalid(
      "a slot name in capitals",
      rec({ ...binding, keys: { "Main-trade": keyId(TRADE.apiKey) } }),
    ),
    invalid(
      "nine slots",
      rec({
        ...binding,
        keys: Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [`slot-${i}`, keyId(`test-library-key-${i}`)]),
        ),
      }),
    ),
    invalid("no subaccount uid", rec(without(binding, "subaccount_uid"))),
    invalid("a subaccount uid as a number", rec({ ...binding, subaccount_uid: 448811 })),
    invalid("no manifest hash", rec(without(binding, "manifest"))),
    invalid("an envelope beside the key ids", rec(binding, { envelopes: {} })),
    invalid("a key request's type", rec({ ...binding, type: "key_request" })),
    invalid("an id that is not the body's hash", { id: "00".repeat(32), body: binding }, "code"),
    invalid(
      "one key in two slots",
      rec({
        ...binding,
        keys: { "main-trade": keyId(TRADE.apiKey), "main-read": keyId(TRADE.apiKey) },
      }),
      "code",
    ),
  ],
  // Judged by the manifest the reader holds as approved for the strategy ("by": "held").
  // `problem` is what the manifest rule answers, null when it accepts.
  held: [
    heldCase("both slots of the approved manifest", binding, null),
    heldCase("one slot of the approved manifest", tradeOnly, null),
    heldCase(
      "another version of the manifest",
      { ...binding, manifest: "ab".repeat(32) },
      "manifest: not the approved manifest",
    ),
    heldCase(
      "another strategy",
      { ...binding, strategy: "Other-001" },
      "strategy: not the manifest's",
    ),
    heldCase(
      "another subaccount",
      { ...binding, subaccount: "other" },
      "subaccount: not the manifest's",
    ),
    heldCase(
      "another subaccount uid",
      { ...binding, subaccount_uid: "448899" },
      "subaccount_uid: not the manifest's",
    ),
    heldCase(
      "a slot the manifest does not have",
      { ...binding, keys: { ...binding.keys, "spare-read": keyId(OTHER.apiKey) } },
      "keys: spare-read is not a slot of the manifest",
    ),
  ],
});
