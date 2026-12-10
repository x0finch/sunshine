import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { keyFingerprint } from "@/lib/key-intake";
import { intakeFingerprints } from "./vectors";

const script = fileURLToPath(new URL("../../../ops/keys/sunshine-keys.sh", import.meta.url));

describe("the keys page names a recipient key by the words the setup script printed", () => {
  test.each(intakeFingerprints)("$words", async ({ spki, words }) => {
    expect(await keyFingerprint(spki)).toBe(words);
  });

  test("for keys the script itself just made", async () => {
    const out = execFileSync("bash", [script], { encoding: "utf8" });
    const value = (name: string) => {
      const m = out.match(new RegExp(`名称：${name}\\n.*\\n  值：  (\\S+)`));
      if (!m) throw new Error(`the script printed no ${name}`);
      return m[1];
    };
    const words = (who: string) => {
      const m = out.match(new RegExp(`${who}：\\s*(.+)`));
      if (!m) throw new Error(`the script printed no words for ${who}`);
      return m[1].trim();
    };
    expect(await keyFingerprint(value("SIGNER_INTAKE_PUBLIC_KEY"))).toBe(words("签名机核对词"));
    expect(await keyFingerprint(value("SUPERVISOR_INTAKE_PUBLIC_KEY"))).toBe(words("引擎核对词"));
  });
});
