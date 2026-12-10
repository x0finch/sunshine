import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { loadConfig, parseConfig } from "../src/config.ts";
import { softPasskey } from "./helpers/passkey.ts";

const rules = { instruments: ["BTC-USD-"], maxSize: "20", priceBand: 0.2 };

function file(body: object): string {
  const path = join(mkdtempSync(join(tmpdir(), "signer-config-")), "signer.json");
  writeFileSync(path, JSON.stringify(body));
  return path;
}

describe("signer.json", () => {
  it("may leave the passkey out on the first deploy, before one exists", () => {
    expect(loadConfig(file({ env: "release", rules })).passkey).toBeNull();
  });

  it("can come as the text of a secret instead of a file, with the same checks", () => {
    expect(parseConfig(JSON.stringify({ env: "release", rules })).rules).toEqual(rules);
    expect(() => parseConfig(JSON.stringify({ env: "prod", rules }))).toThrow("bad env");
  });

  it("still refuses a passkey with a field missing", () => {
    const { credentialId } = softPasskey().config;
    const half = { env: "release", rules, passkey: { credentialId, rpId: "x", origin: "y" } };
    expect(() => loadConfig(file(half))).toThrow("passkey.publicKeySpki is missing");
  });
});
