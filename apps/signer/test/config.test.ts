import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { configFromEnv, consoleUrl, loadConfig } from "../src/config.ts";
import { softPasskey } from "./helpers/passkey.ts";

function file(body: object): string {
  const path = join(mkdtempSync(join(tmpdir(), "signer-config-")), "signer.json");
  writeFileSync(path, JSON.stringify(body));
  return path;
}

describe("signer.json", () => {
  it("may leave the passkey out on the first deploy, before one exists", () => {
    expect(loadConfig(file({ env: "live" })).passkey).toBeNull();
  });

  it("comes from the environment on Fly: no file, the passkey once there is one", () => {
    expect(configFromEnv({}).passkey).toBeNull();
    const { credentialId } = softPasskey().config;
    const half = JSON.stringify({ credentialId, rpId: "x", origin: "y" });
    expect(() => configFromEnv({ APPROVAL_PASSKEY: half })).toThrow(
      "passkey.publicKeySpki is missing",
    );
    // No machine-wide environment: each strategy's enable chooses demo or live.
    expect(Object.keys(configFromEnv({}))).not.toContain("env");
  });

  it("still refuses a passkey with a field missing", () => {
    const { credentialId } = softPasskey().config;
    const half = { env: "live", passkey: { credentialId, rpId: "x", origin: "y" } };
    expect(() => loadConfig(file(half))).toThrow("passkey.publicKeySpki is missing");
  });

  it("takes the console's URL for the link in a pending order's message, and has none without it", () => {
    expect(consoleUrl(undefined)).toBeNull();
    expect(consoleUrl("")).toBeNull();
    expect(consoleUrl("sunshine-console.fly.dev")).toBeNull();
    expect(consoleUrl("https://sunshine-console.fly.dev/")).toBe(
      "https://sunshine-console.fly.dev",
    );
  });

  it("takes the egress IPs a library key must be bound to, and has none unless they are set", () => {
    expect(configFromEnv({}).egressIps).toBeNull();
    expect(configFromEnv({ SIGNER_EGRESS_IPS: "" }).egressIps).toBeNull();
    expect(configFromEnv({ SIGNER_EGRESS_IPS: "203.0.113.7, 2001:db8::1" }).egressIps).toEqual([
      "203.0.113.7",
      "2001:db8::1",
    ]);
    expect(loadConfig(file({ env: "live", egress_ips: ["203.0.113.7"] })).egressIps).toEqual([
      "203.0.113.7",
    ]);
    expect(() => configFromEnv({ SIGNER_EGRESS_IPS: "sin.fly.dev" })).toThrow(
      "egress_ips: sin.fly.dev is not an IP address",
    );
  });
});
