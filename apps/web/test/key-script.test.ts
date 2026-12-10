import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

const script = fileURLToPath(new URL("../../../ops/keys/sunshine-keys.sh", import.meta.url));

// What the console seals to, the signer and the supervisor must open; what the signer signs
// receipts with, the engine must verify.
test("the setup script prints keys whose halves belong together", () => {
  const out = execFileSync("bash", [script], { encoding: "utf8" });
  const value = (name: string) => {
    const m = out.match(new RegExp(`名称：${name}\\n.*\\n  值：  (\\S+)`));
    if (!m) throw new Error(`the script printed no ${name}`);
    return m[1];
  };
  const publicOf = (pkcs8: string) =>
    createPublicKey(
      createPrivateKey({ key: Buffer.from(pkcs8, "base64"), format: "der", type: "pkcs8" }),
    )
      .export({ format: "der", type: "spki" })
      .toString("base64");
  expect(publicOf(value("SIGNER_INTAKE_KEY"))).toBe(value("SIGNER_INTAKE_PUBLIC_KEY"));
  expect(publicOf(value("SUPERVISOR_INTAKE_KEY"))).toBe(value("SUPERVISOR_INTAKE_PUBLIC_KEY"));
  expect(value("SIGNER_INTAKE_KEY")).not.toBe(value("SUPERVISOR_INTAKE_KEY"));

  const seed = Buffer.from(value("SIGNER_RECEIPT_KEY_SEED"), "hex");
  const ed25519 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const receiptPublic = createPublicKey(
    createPrivateKey({ key: ed25519, format: "der", type: "pkcs8" }),
  )
    .export({ format: "der", type: "spki" })
    .subarray(12)
    .toString("hex");
  expect(receiptPublic).toBe(value("SIGNER_RECEIPT_PUBLIC_KEY"));

  const masters = ["SIGNER_MASTER_KEY", "SUPERVISOR_MASTER_KEY", "BETTER_AUTH_SECRET"].map(value);
  for (const m of masters) expect(m).toMatch(/^[0-9a-f]{64}$/);
  expect(new Set(masters).size).toBe(3);
});
