// Writes contracts/vectors/key_intake.json: fixed test keys and envelopes every implementation
// must open and hash identically. Run after a change to the envelope format; review the diff.
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { envelopeHash, requestId, sealEnvelope, type KeyRequestBody } from "../src/intake.ts";

const recipients = ["signer", "supervisor"] as const;
const keys = Object.fromEntries(
  recipients.map((r) => [r, generateKeyPairSync("ec", { namedCurve: "P-256" })]),
);
const plaintext = { apiKey: "test-key", secret: "test-secret", passphrase: "test-pass" };
const trade = sealEnvelope(
  plaintext,
  "signer",
  keys.signer!.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
);
const read = sealEnvelope(
  plaintext,
  "supervisor",
  keys.supervisor!.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
);
const body: KeyRequestBody = {
  version: 1,
  type: "key_request",
  strategy: "SmaStrike-001",
  subaccount: "sma",
  nonce: "0123456789abcdef0123456789abcdef",
  expires_at: "2026-12-08T09:10:00Z",
  envelopes: { trade: envelopeHash(trade), read: envelopeHash(read) },
};
const vector = {
  note: "Test keys only. Each recipient's private key opens its envelope to `plaintext`.",
  private_keys_pkcs8: Object.fromEntries(
    recipients.map((r) => [
      r,
      keys[r]!.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    ]),
  ),
  plaintext,
  request: { id: requestId(body), body, envelopes: { trade, read } },
};
writeFileSync(
  new URL("../../../contracts/vectors/key_intake.json", import.meta.url),
  `${JSON.stringify(vector, null, 2)}\n`,
);
