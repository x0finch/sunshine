import { describe, expect, it } from "vite-plus/test";
import { generateKeyPairSync } from "node:crypto";
import { challengeFor, spkiToCose, verifyApproval } from "../src/passkey.ts";
import { softPasskey } from "./helpers/passkey.ts";

const ITEM = "60affbbde682b94c067ed75b0629d9b4fda1eb5e73e39171e608f8c67fdc9d64";
const OTHER = "b".repeat(64);

describe("passkey approvals", () => {
  const { config, approve } = softPasskey();

  it("accepts the configured passkey over this item", async () => {
    expect(await verifyApproval(ITEM, approve(ITEM), config)).toBe(true);
  });

  it("refuses an approval of another item", async () => {
    expect(await verifyApproval(OTHER, approve(ITEM), config)).toBe(false);
  });

  it("refuses another origin, another site or no user verification", async () => {
    expect(
      await verifyApproval(ITEM, approve(ITEM, { origin: "https://evil.example" }), config),
    ).toBe(false);
    expect(await verifyApproval(ITEM, approve(ITEM, { rpId: "evil.example" }), config)).toBe(false);
    expect(await verifyApproval(ITEM, approve(ITEM, { flags: 0x01 }), config)).toBe(false);
  });

  it("refuses a different passkey", async () => {
    const stranger = softPasskey();
    const a = stranger.approve(ITEM);
    expect(await verifyApproval(ITEM, a, config)).toBe(false);
    expect(await verifyApproval(ITEM, { ...a, credentialId: config.credentialId }, config)).toBe(
      false,
    );
  });

  it("encodes the challenge as the raw bytes of the id", () => {
    expect(Buffer.from(challengeFor(ITEM), "base64url").toString("hex")).toBe(ITEM);
  });
});

describe("spkiToCose", () => {
  it("turns the browser's key into the one the verifier reads, and refuses other curves", () => {
    const { config } = softPasskey();
    expect(spkiToCose(config.publicKeySpki)).toBe(config.publicKey);
    const ed = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
    expect(() => spkiToCose(ed.toString("base64url"))).toThrow("P-256");
  });
});
