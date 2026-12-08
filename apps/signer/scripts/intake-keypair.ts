// Makes a key-intake keypair, run by a human at setup: the private half goes into the
// recipient's secrets (SIGNER_INTAKE_KEY or SUPERVISOR_INTAKE_KEY), the public half into the
// console's environment. Prints to stdout only; nothing is written to disk.
import { createHash, generateKeyPairSync } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const spki = publicKey.export({ format: "der", type: "spki" });
console.log(
  `private (PKCS#8, base64): ${privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}`,
);
console.log(`public (SPKI, base64):    ${spki.toString("base64")}`);
console.log(
  `fingerprint:              ${createHash("sha256").update(spki).digest("hex").slice(0, 12)}`,
);
