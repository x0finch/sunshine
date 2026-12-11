import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { configFromEnv, loadConfig } from "../src/config.ts";
import { softPasskey } from "./helpers/passkey.ts";

const rules = { instruments: ["BTC-USD-"], maxSize: "20", priceBand: 0.2 };

function file(body: object): string {
  const path = join(mkdtempSync(join(tmpdir(), "signer-config-")), "signer.json");
  writeFileSync(path, JSON.stringify(body));
  return path;
}

describe("signer.json", () => {
  it("may leave the passkey out on the first deploy, before one exists", () => {
    expect(loadConfig(file({ env: "live", rules })).passkey).toBeNull();
  });

  it("comes from the environment on Fly: no file, no rules, the passkey once there is one", () => {
    expect(configFromEnv({ SIGNER_ENV: "live" }).passkey).toBeNull();
    expect(configFromEnv({ SIGNER_ENV: "live" }).rules).toEqual({});
    const { credentialId } = softPasskey().config;
    const half = JSON.stringify({ credentialId, rpId: "x", origin: "y" });
    expect(() => configFromEnv({ SIGNER_ENV: "live", APPROVAL_PASSKEY: half })).toThrow(
      "passkey.publicKeySpki is missing",
    );
    expect(() => configFromEnv({})).toThrow("bad env");
    expect(() => configFromEnv({ SIGNER_ENV: "preview" })).toThrow("bad env preview: demo or live");
  });

  it("still refuses a passkey with a field missing", () => {
    const { credentialId } = softPasskey().config;
    const half = { env: "live", rules, passkey: { credentialId, rpId: "x", origin: "y" } };
    expect(() => loadConfig(file(half))).toThrow("passkey.publicKeySpki is missing");
  });

  it("takes the egress IPs a library key must be bound to, and has none unless they are set", () => {
    expect(configFromEnv({ SIGNER_ENV: "live" }).egressIps).toBeNull();
    expect(configFromEnv({ SIGNER_ENV: "live", SIGNER_EGRESS_IPS: "" }).egressIps).toBeNull();
    expect(
      configFromEnv({ SIGNER_ENV: "live", SIGNER_EGRESS_IPS: "203.0.113.7, 2001:db8::1" })
        .egressIps,
    ).toEqual(["203.0.113.7", "2001:db8::1"]);
    expect(loadConfig(file({ env: "live", egress_ips: ["203.0.113.7"] })).egressIps).toEqual([
      "203.0.113.7",
    ]);
    expect(() => configFromEnv({ SIGNER_ENV: "live", SIGNER_EGRESS_IPS: "sin.fly.dev" })).toThrow(
      "egress_ips: sin.fly.dev is not an IP address",
    );
  });
});
