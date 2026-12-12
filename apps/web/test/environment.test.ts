// Where a strategy trades, as the human chooses it when enabling, and the key library keys the
// console offers for it and adds to it, checked against the shared contract.
import { createPrivateKey, createPublicKey, webcrypto } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vite-plus/test";
import {
  bindingManifestProblem,
  keyBindingProblems,
  libraryKeyProblems,
  registrationV2Problems,
} from "@sunshine/signer/contracts";
import { itemHash } from "@/lib/item-hash";
import type { Envelope } from "@/lib/key-intake";
import { buildKeyBinding, buildLibraryAdd, enableSlots, type LibraryKey } from "@/lib/library";
import { readManifest } from "@/lib/manifest";
import { buildEnableV2 } from "@/lib/registration-v2";
import { ITEM_KEY, hosted } from "./helpers/agent-reads.ts";

const CONTRACTS = new URL("../../../contracts/", import.meta.url);
const vector = (name: string) =>
  JSON.parse(readFileSync(new URL(`vectors/${name}`, CONTRACTS), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
for (const name of readdirSync(new URL("schemas/", CONTRACTS)))
  ajv.addSchema(JSON.parse(readFileSync(new URL(`schemas/${name}`, CONTRACTS), "utf8")));
const valid = (schema: string, record: unknown) =>
  ajv.validate(`https://sunshine.local/contracts/${schema}.schema.json`, record) ||
  ajv.errorsText();

const manifest = readManifest(hosted())!;

describe("enabling a strategy", () => {
  test("signs the environment the human chose, which the contract requires", async () => {
    const live = await buildEnableV2(manifest, ITEM_KEY, "live");
    const demo = await buildEnableV2(manifest, ITEM_KEY, "demo");
    const { env: _, ...body } = live.body;
    const unnamed = { id: await itemHash(body), body };

    expect(live.body.env).toBe("live");
    expect(demo.body.env).toBe("demo");
    expect(registrationV2Problems(live)).toEqual([]);
    expect(valid("registration.v2", demo)).toBe(true);
    // The id the passkey signs covers the choice: the two enables are different records.
    expect(live.id).not.toBe(demo.id);
    expect(registrationV2Problems(unnamed)).not.toEqual([]);
  });
});

/** A key its holder reported as stored, for the manifest's sub-account, bound to nothing. */
function key(over: Partial<LibraryKey> & Pick<LibraryKey, "keyId" | "holder">): LibraryKey {
  return {
    name: over.keyId,
    state: "stored",
    reason: null,
    uid: manifest.subaccount_uid,
    label: null,
    env: "demo",
    ipBound: true,
    bound: null,
    ...over,
  };
}

describe("the keys offered for each slot", () => {
  const library = [
    key({ keyId: "demo-read", holder: "supervisor" }),
    key({ keyId: "demo-trade", holder: "signer" }),
    key({ keyId: "live-read", holder: "supervisor", env: "live" }),
    // Not offered: another account, another strategy's slot, refused, not yet reported.
    key({ keyId: "live-trade-elsewhere", holder: "signer", env: "live", uid: "1" }),
    key({
      keyId: "live-trade-taken",
      holder: "signer",
      env: "live",
      bound: { strategy: "Other-1", slot: "main-trade" },
    }),
    key({ keyId: "live-trade-refused", holder: "signer", env: "live", state: "venue_refused" }),
    key({ keyId: "live-trade-unknown", holder: "signer", env: null }),
  ];
  const offered = (env: "demo" | "live") =>
    Object.fromEntries(
      enableSlots(manifest, env, library).map((s) => [s.slot, s.missing ?? s.key?.keyId]),
    );

  test("are only the library keys of the environment chosen", () => {
    expect(offered("demo")).toEqual({ "main-read": "demo-read", "main-trade": "demo-trade" });
  });

  test("name what is missing when no key of that environment fits", () => {
    expect(offered("live")).toEqual({
      "main-read": "live-read",
      "main-trade": "没有实盘交易密钥",
    });
  });

  test("keep a key already bound to this strategy, to enable it again", () => {
    const own = key({
      keyId: "live-trade-own",
      holder: "signer",
      env: "live",
      bound: { strategy: manifest.id, slot: "main-trade" },
    });
    const free = key({ keyId: "live-trade-a-free", holder: "signer", env: "live" });
    const slots = enableSlots(manifest, "live", [...library, free, own]);
    expect(slots.find((s) => s.slot === "main-trade")?.key?.keyId).toBe("live-trade-own");
  });
});

describe("binding the keys shown", () => {
  const hex = (c: string) => c.repeat(64);
  const library = [
    key({ keyId: hex("a"), holder: "supervisor", env: "live" }),
    key({ keyId: hex("b"), holder: "signer", env: "live" }),
    key({ keyId: hex("c"), holder: "signer", env: "demo" }),
  ];

  test("names exactly the key shown for each slot, for the manifest shown", async () => {
    const slots = enableSlots(manifest, "live", library);
    const binding = await buildKeyBinding(manifest, slots);
    const shown = Object.fromEntries(slots.map((s) => [s.slot, s.key?.keyId]));

    expect(binding.body.keys).toEqual(shown);
    expect(binding.body.keys).toEqual({ "main-read": hex("a"), "main-trade": hex("b") });
    expect(binding.body.manifest).toBe(await itemHash({ ...manifest }));
    expect(valid("key_binding", binding)).toBe(true);
    expect(keyBindingProblems(binding)).toEqual([]);
    expect(bindingManifestProblem(binding.body, manifest as never)).toBeNull();
    // No environment: the holders check the key's against the strategy's.
    expect("env" in binding.body).toBe(false);
  });

  test("is not built while a slot has no key", async () => {
    const slots = enableSlots(manifest, "live", library.slice(0, 1));
    await expect(buildKeyBinding(manifest, slots)).rejects.toThrow("没有实盘交易密钥");
  });

  test("never puts one key in two slots", () => {
    const two = {
      ...manifest,
      keys: [
        { ...manifest.keys.find((k) => k.permission === "trade")!, slot: "trade-a" },
        { ...manifest.keys.find((k) => k.permission === "trade")!, slot: "trade-b" },
      ],
    };
    const slots = enableSlots(two, "live", library);
    expect(slots.map((s) => s.key?.keyId ?? s.missing)).toEqual([hex("b"), "没有实盘交易密钥"]);
  });
});

describe("adding a key to the library", () => {
  const LIBRARY = vector("library_key.json") as {
    private_keys_pkcs8: Record<"signer" | "supervisor", string>;
    key_ids: { api_key: string; key_id: string }[];
  };
  const spki = (pkcs8: string) =>
    createPublicKey(
      createPrivateKey({ key: Buffer.from(pkcs8, "base64"), format: "der", type: "pkcs8" }),
    )
      .export({ format: "der", type: "spki" })
      .toString("base64");
  const recipients = {
    signer: spki(LIBRARY.private_keys_pkcs8.signer),
    supervisor: spki(LIBRARY.private_keys_pkcs8.supervisor),
  };
  const [trade, read] = LIBRARY.key_ids;
  const KEY = { apiKey: trade.api_key, secret: "fake-secret-1", passphrase: "fake-pass-1" };

  /** What a holder does with the envelope; fails for any other holder's key. */
  async function open(envelope: Envelope, holder: "signer" | "supervisor") {
    const subtle = webcrypto.subtle;
    const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;
    const b = (text: string) => Buffer.from(text, "base64");
    const own = await subtle.importKey(
      "pkcs8",
      b(LIBRARY.private_keys_pkcs8[holder]),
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
        info: new TextEncoder().encode(`sunshine/key-intake/v1/${holder}`),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plain = await subtle.decrypt(
      { name: "AES-GCM", iv: b(envelope.iv), additionalData: new TextEncoder().encode(holder) },
      wrap,
      b(envelope.ct),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  }

  test("seals a trade key to the signer alone, named by the hash of its API key", async () => {
    const add = await buildLibraryAdd("trade", KEY, recipients);

    expect(libraryKeyProblems(add)).toEqual([]);
    expect(add.body.recipient).toBe("signer");
    expect(add.envelope.recipient).toBe("signer");
    expect(add.body.key_id).toBe(trade.key_id);
    expect(await open(add.envelope, "signer")).toEqual(KEY);
    await expect(open(add.envelope, "supervisor")).rejects.toThrow(/operation/i);
  });

  test("seals a read-only key to the supervisor alone", async () => {
    const add = await buildLibraryAdd("read", { ...KEY, apiKey: read.api_key }, recipients);

    expect(libraryKeyProblems(add)).toEqual([]);
    expect(add.body.recipient).toBe("supervisor");
    expect(add.body.key_id).toBe(read.key_id);
    await expect(open(add.envelope, "signer")).rejects.toThrow(/operation/i);
  });

  test("sends nothing of the key in the clear", async () => {
    const sent = JSON.stringify(await buildLibraryAdd("trade", KEY, recipients));

    for (const part of Object.values(KEY)) expect(sent).not.toContain(part);
  });
});
