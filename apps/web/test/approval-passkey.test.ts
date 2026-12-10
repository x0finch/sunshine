import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { configFromEnv } from "../../signer/src/config.ts";
import { approvalPasskeyCommands } from "../src/lib/approval-passkey.ts";

const passkey = {
  credentialId: "AbC-_123",
  publicKeySpki: generateKeyPairSync("ec", { namedCurve: "P-256" })
    .publicKey.export({ format: "der", type: "spki" })
    .toString("base64url"),
  rpId: "sunshine-console.fly.dev",
  origin: "https://sunshine-console.fly.dev",
};

// The commands the passkey page prints, pasted into a shell, set on both apps a secret the
// signer accepts as this passkey. `fly` is a stand-in that records what it was given.
test("the printed commands give the engine and the signer the same accepted passkey", () => {
  const dir = mkdtempSync(join(tmpdir(), "fly-"));
  const log = join(dir, "calls");
  writeFileSync(join(dir, "fly"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${log}"\n`);
  chmodSync(join(dir, "fly"), 0o755);
  execFileSync("bash", ["-c", approvalPasskeyCommands(passkey)], {
    env: { PATH: `${dir}:${process.env.PATH}` },
  });

  const lines = readFileSync(log, "utf8").trim().split("\n");
  const apps = lines.filter((_, i) => lines[i - 1] === "-a");
  expect(apps).toEqual(["sunshine-engine", "sunshine-signer"]);
  const values = lines.filter((l) => l.startsWith("APPROVAL_PASSKEY="));
  expect(values).toHaveLength(2);
  for (const v of values) {
    const env = { SIGNER_ENV: "release", APPROVAL_PASSKEY: v.slice("APPROVAL_PASSKEY=".length) };
    const accepted = configFromEnv(env).passkey;
    expect(accepted).toMatchObject({
      credentialId: passkey.credentialId,
      rpId: passkey.rpId,
      origin: passkey.origin,
    });
    expect(accepted?.publicKey).toBeTruthy();
  }
});
