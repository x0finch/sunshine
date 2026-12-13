// What the human's passkey signs to put an agent strategy live or take it off: version 3
// registrations, checked against the shared contract and its vectors.
import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import canonicalize from "canonicalize";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { readManifest } from "@/lib/manifest";
import { buildDisable, buildEnable, type EnableKeys } from "@/lib/registration";
import { review } from "@/lib/review";
import { gatherReview } from "@/lib/server/manifests";
import { MemoryReads, ITEM_KEY, hashOf, hosted } from "./helpers/agent-reads.ts";

const CONTRACTS = new URL("../../../contracts/", import.meta.url);
const vector = (name: string) =>
  JSON.parse(readFileSync(new URL(`vectors/${name}`, CONTRACTS), "utf8"));

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
for (const name of readdirSync(new URL("schemas/", CONTRACTS)))
  ajv.addSchema(JSON.parse(readFileSync(new URL(`schemas/${name}`, CONTRACTS), "utf8")));
const valid = (schema: string, record: unknown) =>
  ajv.validate(`https://sunshine.local/contracts/${schema}.schema.json`, record) ||
  ajv.errorsText();

const REGISTRATIONS = vector("registration.v3.json").valid as {
  name: string;
  registration: { id: string; body: Record<string, any> };
  manifest_hash: string;
}[];
const ENABLE = REGISTRATIONS.find((r) => r.name === "enable")!.registration;
const DISABLE = REGISTRATIONS.find((r) => r.name === "disable")!.registration;
const at = (expires: string) => new Date(Date.parse(expires) - 10 * 60_000);
const KEYS: EnableKeys = {
  trade: { keyId: ENABLE.body.keys.trade, uid: ENABLE.body.subaccount_uid },
  read: { keyId: ENABLE.body.keys.read, uid: ENABLE.body.subaccount_uid },
};

let e: MemoryReads;
beforeAll(() => {
  e = new MemoryReads();
});

describe("the version 3 registration", () => {
  test("for an enable is the shared vector, byte for byte, given its clock and nonce", async () => {
    const manifest = readManifest(ENABLE.body.manifest)!;
    const built = await buildEnable(manifest, ENABLE.body.item_public_key, ENABLE.body.env, KEYS, {
      now: at(ENABLE.body.expires_at),
      nonce: ENABLE.body.nonce,
    });
    expect(canonicalize(built)).toBe(canonicalize(ENABLE));
    expect(valid("registration.v3", built)).toBe(true);
  });

  test("for a disable names the live manifest's hash and is the shared vector", async () => {
    const manifest = readManifest(ENABLE.body.manifest)!;
    const built = await buildDisable(manifest, DISABLE.body.manifest_hash, {
      now: at(DISABLE.body.expires_at),
      nonce: DISABLE.body.nonce,
    });
    expect(canonicalize(built)).toBe(canonicalize(DISABLE));
    expect(valid("registration.v3", built)).toBe(true);
  });

  test("a disable is not built for a manifest other than the live one", async () => {
    const manifest = readManifest(hosted({ title: "Another" }))!;
    await expect(buildDisable(manifest, DISABLE.body.manifest_hash)).rejects.toThrow(
      "所示策略描述不是已上线的版本",
    );
  });

  test("each registration has a nonce of its own and ten minutes to live", async () => {
    const manifest = readManifest(hosted())!;
    const now = new Date("2026-12-09T09:00:00.500Z");
    const [a, b] = await Promise.all([
      buildEnable(manifest, ITEM_KEY, "demo", KEYS, { now }),
      buildEnable(manifest, ITEM_KEY, "demo", KEYS, { now }),
    ]);
    expect(a.body.nonce).not.toBe(b.body.nonce);
    expect(a.id).not.toBe(b.id);
    expect(a.body.expires_at).toBe("2026-12-09T09:10:00Z");
    expect(valid("registration.v3", a)).toBe(true);
  });

  test("what a human reviewed is what is signed", async () => {
    const m = hosted();
    e.strategy(m);
    const hash = e.propose(m);
    const r = await review(hash, (await gatherReview(e.reads, hash))!);
    expect(r?.blocked).toEqual([]);
    const registration = await buildEnable(r!.manifest, ITEM_KEY, "demo", KEYS);
    // The passkey's challenge is the registration id; the signer and the supervisor hash
    // the carried manifest themselves and must arrive at the hash the human saw.
    expect(registration.id).toBe(hashOf(registration.body));
    expect(hashOf(registration.body.manifest)).toBe(r!.hash);
    expect(registration.body.manifest).toEqual(m);
    expect(registration.body.strategy).toBe(m.id);
  });

  test("is not built for two keys of different subaccounts, or one key twice", async () => {
    const manifest = readManifest(hosted())!;
    await expect(
      buildEnable(manifest, ITEM_KEY, "demo", { ...KEYS, read: { ...KEYS.read, uid: "1" } }),
    ).rejects.toThrow("两把密钥须属于同一个子账户");
    await expect(
      buildEnable(manifest, ITEM_KEY, "demo", { ...KEYS, trade: { ...KEYS.trade, uid: null } }),
    ).rejects.toThrow("两把密钥须属于同一个子账户");
    await expect(
      buildEnable(manifest, ITEM_KEY, "demo", { ...KEYS, read: { ...KEYS.trade } }),
    ).rejects.toThrow("交易密钥与只读密钥须是两把密钥");
  });
});
