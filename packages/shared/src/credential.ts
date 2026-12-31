// What the engine shows the frontend in place of ENGINE_TOKEN, so that the frontend never sees
// ENGINE_TOKEN itself: the engine's key, which opens what is sealed for the engine alone, is worked
// out from ENGINE_TOKEN too (apps/engine/src/keys/seal.ts), in another way, and one cannot be worked
// out from the other. For the engine and the release, which run on Node or Bun.
import { hkdfSync } from "node:crypto";

export const engineCredential = (token: string): string =>
  Buffer.from(hkdfSync("sha256", token, "sunshine", "engine credential", 32)).toString("base64url");
