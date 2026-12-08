// Throwaway keys for one rehearsal run, printed as KEY=value lines.
import { generateKeyPairSync, randomBytes } from "node:crypto";

const lines = [];
for (const name of ["SIGNER_INTAKE", "SUPERVISOR_INTAKE"]) {
  const k = generateKeyPairSync("ec", { namedCurve: "P-256" });
  lines.push(`${name}_KEY=${k.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}`);
  lines.push(`${name}_PUB=${k.publicKey.export({ format: "der", type: "spki" }).toString("base64")}`);
}
for (const name of ["SIGNER_MASTER", "SUPERVISOR_MASTER"]) lines.push(`${name}=${randomBytes(32).toString("hex")}`);
lines.push(`CONTROL_TOKEN=${randomBytes(24).toString("hex")}`);
console.log(lines.join("\n"));
