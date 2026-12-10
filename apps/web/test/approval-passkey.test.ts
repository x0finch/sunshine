import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { configFromEnv } from "../../signer/src/config.ts";
import { approvalPasskeyValue, passkeyState } from "../src/lib/approval-passkey.ts";

const passkey = {
  credentialId: "AbC-_123",
  publicKeySpki: generateKeyPairSync("ec", { namedCurve: "P-256" })
    .publicKey.export({ format: "der", type: "spki" })
    .toString("base64url"),
  rpId: "sunshine-console.fly.dev",
  origin: "https://sunshine-console.fly.dev",
};

// The value the passkey page offers to copy, set as APPROVAL_PASSKEY, is the passkey to the
// signer.
test("the value the page offers is accepted by the signer as that passkey", () => {
  const env = { SIGNER_ENV: "release", APPROVAL_PASSKEY: approvalPasskeyValue(passkey) };
  const accepted = configFromEnv(env).passkey;
  expect(accepted).toMatchObject({
    credentialId: passkey.credentialId,
    rpId: passkey.rpId,
    origin: passkey.origin,
  });
  expect(accepted?.publicKey).toBeTruthy();
});

test("the page tells set, unset, unknown and mismatched apart", () => {
  const set = { credentialId: "cred-1" };
  expect(passkeyState(set, set)).toBe("已设置");
  expect(passkeyState({ credentialId: null }, { credentialId: null })).toBe("未设置");
  expect(passkeyState(set, { credentialId: "cred-2" })).toBe("不一致");
  expect(passkeyState(set, { credentialId: null })).toBe("不一致");
  expect(passkeyState(null, set)).toBe("未知");
});
