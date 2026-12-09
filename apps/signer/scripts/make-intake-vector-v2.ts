// Writes contracts/vectors/key_intake.v2.json: a version 2 key request, envelopes keyed by the
// slots of the hosted manifest in manifest.json and sealed to the test keys of key_intake.json.
// Run after scripts/make_manifest_vectors.py in apps/engine; review the diff.
import { createPublicKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { bodyHash } from "../src/codec.ts";
import { envelopeHash, intakeKeyFromBase64, sealEnvelope, type Recipient } from "../src/intake.ts";

const dir = new URL("../../../contracts/vectors/", import.meta.url);
const read = (name: string) => JSON.parse(readFileSync(new URL(name, dir), "utf8"));
const v1 = read("key_intake.json");
const hosted = read("manifest.json").valid[0];
const spki = (r: Recipient) =>
  createPublicKey(intakeKeyFromBase64(v1.private_keys_pkcs8[r]))
    .export({ format: "der", type: "spki" })
    .toString("base64");
const recipientOf = { trade: "signer", read: "supervisor" } as const;
const envelopes = Object.fromEntries(
  (hosted.manifest.keys as { slot: string; permission: "trade" | "read" }[]).map((k) => [
    k.slot,
    sealEnvelope(v1.plaintext, recipientOf[k.permission], spki(recipientOf[k.permission])),
  ]),
);
const body = {
  version: 2,
  type: "key_request",
  strategy: hosted.manifest.id,
  subaccount: hosted.manifest.subaccount,
  manifest: hosted.hash,
  nonce: "0123456789abcdef0123456789abcdef",
  expires_at: "2026-12-09T09:10:00Z",
  envelopes: Object.fromEntries(Object.entries(envelopes).map(([s, e]) => [s, envelopeHash(e)])),
};
const vector = {
  note: "Test keys only: the private keys and plaintext of key_intake.json open these envelopes. Slots and manifest hash are the hosted manifest's in manifest.json.",
  request: { id: bodyHash(body), body, envelopes },
};
writeFileSync(new URL("key_intake.v2.json", dir), `${JSON.stringify(vector, null, 2)}\n`);
