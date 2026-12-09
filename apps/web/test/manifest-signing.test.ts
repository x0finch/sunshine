// What the human's passkey signs for an agent strategy, and what the console hands to the
// engine: version 2 registrations and key requests, checked against the shared contract and
// its vectors.
import { createPrivateKey, createPublicKey, webcrypto } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import canonicalize from "canonicalize";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { itemHash } from "@/lib/item-hash";
import { buildRequestV2, type Envelope } from "@/lib/key-intake";
import { readManifest } from "@/lib/manifest";
import { buildDisableV2, buildEnableV2 } from "@/lib/registration-v2";
import { review } from "@/lib/review";
import { engine } from "@/lib/server/engine-http";
import { gatherReview } from "@/lib/server/manifests";
import {
  AgentEngine,
  ITEM_KEY,
  call,
  hashOf,
  hosted,
  startEngine,
} from "./helpers/agent-engine.ts";

const CONTRACTS = new URL("../../../contracts/", import.meta.url);
const vector = (name: string) =>
  JSON.parse(readFileSync(new URL(`vectors/${name}`, CONTRACTS), "utf8"));

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
for (const name of readdirSync(new URL("schemas/", CONTRACTS)))
  ajv.addSchema(JSON.parse(readFileSync(new URL(`schemas/${name}`, CONTRACTS), "utf8")));
const valid = (schema: string, record: unknown) =>
  ajv.validate(`https://sunshine.local/contracts/${schema}.schema.json`, record) ||
  ajv.errorsText();

const REGISTRATIONS = vector("registration.v2.json").valid as {
  name: string;
  registration: { id: string; body: Record<string, any> };
  manifest_hash: string;
}[];
const ENABLE = REGISTRATIONS.find((r) => r.name === "enable")!.registration;
const DISABLE = REGISTRATIONS.find((r) => r.name === "disable")!.registration;
const at = (expires: string) => new Date(Date.parse(expires) - 10 * 60_000);

let e: AgentEngine;
beforeAll(async () => {
  e = await startEngine();
});
afterAll(() => e.stop());

describe("the version 2 registration", () => {
  test("for an enable is the shared vector, byte for byte, given its clock and nonce", async () => {
    const manifest = readManifest(ENABLE.body.manifest)!;
    const built = await buildEnableV2(manifest, ENABLE.body.item_public_key, {
      now: at(ENABLE.body.expires_at),
      nonce: ENABLE.body.nonce,
    });
    expect(canonicalize(built)).toBe(canonicalize(ENABLE));
  });

  test("for a disable names the live manifest's hash and is the shared vector", async () => {
    const manifest = readManifest(ENABLE.body.manifest)!;
    const built = await buildDisableV2(manifest, DISABLE.body.manifest_hash, {
      now: at(DISABLE.body.expires_at),
      nonce: DISABLE.body.nonce,
    });
    expect(canonicalize(built)).toBe(canonicalize(DISABLE));
    expect(valid("registration.v2", built)).toBe(true);
  });

  test("a disable is not built for a manifest other than the live one", async () => {
    const manifest = readManifest(hosted({ title: "Another" }))!;
    await expect(buildDisableV2(manifest, DISABLE.body.manifest_hash)).rejects.toThrow(
      "not the live one",
    );
  });

  test("each registration has a nonce of its own and ten minutes to live", async () => {
    const manifest = readManifest(hosted())!;
    const now = new Date("2026-12-09T09:00:00.500Z");
    const [a, b] = await Promise.all([
      buildEnableV2(manifest, ITEM_KEY, { now }),
      buildEnableV2(manifest, ITEM_KEY, { now }),
    ]);
    expect(a.body.nonce).not.toBe(b.body.nonce);
    expect(a.id).not.toBe(b.id);
    expect(a.body.expires_at).toBe("2026-12-09T09:10:00Z");
    expect(valid("registration.v2", a)).toBe(true);
  });

  test("what a human reviewed is what is signed and what the engine receives", async () => {
    const m = hosted();
    e.strategy(m);
    const hash = e.propose(m);
    const r = await review(hash, (await gatherReview(call, hash))!);
    expect(r?.blocked).toEqual([]);
    const registration = await buildEnableV2(r!.manifest, ITEM_KEY);
    // The passkey's challenge is the registration id; the signer and the supervisor hash
    // the carried manifest themselves and must arrive at the hash the human saw.
    expect(registration.id).toBe(hashOf(registration.body));
    expect(hashOf(registration.body.manifest)).toBe(r!.hash);
    expect(registration.body.manifest).toEqual(m);
    expect(registration.body.strategy).toBe(m.id);

    e.routes["POST /v1/registrations"] = { status: 204 };
    const assertion = {
      credentialId: "fake-credential",
      authenticatorData: "fake-data",
      clientDataJson: "fake-client-data",
      signature: "fake-signature",
    };
    const answer = await engine("/v1/registrations", {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-id": "agt_smuggled" },
      body: JSON.stringify({ registration, assertion }),
    });
    expect(answer.status).toBe(204);
    const got = e.received.at(-1)!;
    expect(got.body).toEqual({ registration, assertion });
    expect(valid("registration.v2", (got.body as { registration: unknown }).registration)).toBe(
      true,
    );
    // A human's call never carries an agent identity.
    expect(got.agent).toBeUndefined();
  });
});

describe("the version 2 key request", () => {
  const INTAKE = vector("key_intake.json") as {
    private_keys_pkcs8: Record<"signer" | "supervisor", string>;
  };
  const V2 = vector("key_intake.v2.json").request as {
    id: string;
    body: Record<string, any>;
    envelopes: Record<string, Envelope>;
  };
  const spki = (pkcs8: string) =>
    createPublicKey(
      createPrivateKey({ key: Buffer.from(pkcs8, "base64"), format: "der", type: "pkcs8" }),
    )
      .export({ format: "der", type: "spki" })
      .toString("base64");
  const recipients = {
    signer: spki(INTAKE.private_keys_pkcs8.signer),
    supervisor: spki(INTAKE.private_keys_pkcs8.supervisor),
  };
  const manifest = readManifest(vector("manifest.json").valid[0].manifest)!;
  const FAKE_TRADE = {
    apiKey: "fake-trade-key",
    secret: "fake-trade-secret",
    passphrase: "fake-1",
  };
  const FAKE_READ = { apiKey: "fake-read-key", secret: "fake-read-secret", passphrase: "fake-2" };

  /** What a recipient does with its envelope; fails for any other recipient's key. */
  async function open(envelope: Envelope, recipient: "signer" | "supervisor") {
    const subtle = webcrypto.subtle;
    const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;
    const b = (text: string) => Buffer.from(text, "base64");
    const own = await subtle.importKey(
      "pkcs8",
      b(INTAKE.private_keys_pkcs8[recipient]),
      ecdh,
      false,
      ["deriveBits"],
    );
    const epk = await subtle.importKey("spki", b(envelope.epk), ecdh, false, []);
    const shared = await subtle.deriveBits({ name: "ECDH", public: epk }, own, 256);
    const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    const wrap = await subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: b(envelope.epk),
        info: new TextEncoder().encode(`sunshine/key-intake/v1/${recipient}`),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plain = await subtle.decrypt(
      { name: "AES-GCM", iv: b(envelope.iv), additionalData: new TextEncoder().encode(recipient) },
      wrap,
      b(envelope.ct),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  }

  test("the console hashes the shared vector's body and envelopes as every reader does", async () => {
    expect(await itemHash(V2.body)).toBe(V2.id);
    for (const [slot, envelope] of Object.entries(V2.envelopes))
      expect(await itemHash({ ...envelope })).toBe(V2.body.envelopes[slot]);
    expect(V2.body.manifest).toBe(await itemHash(manifest));
  });

  test("seals a trade slot's key to the signer and a read slot's to the supervisor", async () => {
    const hash = await itemHash(manifest);
    const built = await buildRequestV2(
      manifest,
      hash,
      { "main-trade": FAKE_TRADE, "main-read": FAKE_READ },
      recipients,
      { now: at(V2.body.expires_at), nonce: V2.body.nonce },
    );
    expect(valid("key_request.v2", built)).toBe(true);
    expect(built.id).toBe(hashOf(built.body));
    // Everything but the fresh ciphertext is the vector's.
    expect({ ...built.body, envelopes: null }).toEqual({ ...V2.body, envelopes: null });
    expect(Object.keys(built.envelopes)).toEqual(["main-trade", "main-read"]);
    for (const [slot, envelope] of Object.entries(built.envelopes))
      expect(built.body.envelopes[slot]).toBe(hashOf(envelope));
    expect(built.envelopes["main-trade"]!.recipient).toBe("signer");
    expect(built.envelopes["main-read"]!.recipient).toBe("supervisor");
    expect(await open(built.envelopes["main-trade"]!, "signer")).toEqual(FAKE_TRADE);
    expect(await open(built.envelopes["main-read"]!, "supervisor")).toEqual(FAKE_READ);
    await expect(open(built.envelopes["main-trade"]!, "supervisor")).rejects.toThrow(/operation/i);
    expect(JSON.stringify(built)).not.toContain("fake-trade-secret");
  });

  test("one slot may be entered alone", async () => {
    const built = await buildRequestV2(
      manifest,
      await itemHash(manifest),
      { "main-read": FAKE_READ },
      recipients,
    );
    expect(Object.keys(built.body.envelopes)).toEqual(["main-read"]);
    expect(valid("key_request.v2", built)).toBe(true);
  });

  test("no request is built for a slot outside the manifest, or a manifest not approved", async () => {
    const hash = await itemHash(manifest);
    await expect(
      buildRequestV2(manifest, hash, { "other-trade": FAKE_TRADE }, recipients),
    ).rejects.toThrow("slot other-trade is not in the manifest");
    await expect(
      buildRequestV2(manifest, hashOf(hosted()), { "main-read": FAKE_READ }, recipients),
    ).rejects.toThrow("not the approved one");
    await expect(
      buildRequestV2(manifest, null, { "main-read": FAKE_READ }, recipients),
    ).rejects.toThrow("not the approved one");
    await expect(buildRequestV2(manifest, hash, {}, recipients)).rejects.toThrow("no key");
  });
});
