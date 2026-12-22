import { utf8, type Bytes } from "@sunshine/shared/bytes";
import type { VenueRequest } from "@sunshine/shared/records";

export type TradeKey = Record<string, string>;
export interface Algorithm {
  name: string;
  /** What the owner types in once. */
  fields: { name: string; label: string }[];
  sign: (key: TradeKey, at: string, r: VenueRequest) => Promise<Record<string, string>>;
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac: Bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(message)));
  return btoa(String.fromCharCode(...mac));
}

// The fixed set of ways to sign, the same as the engine's (apps/engine/src/engine/venue.py). A
// venue package names one and never brings its own.
export const ALGORITHMS: Record<string, Algorithm> = {
  "okx-hmac-sha256": {
    name: "OKX",
    fields: [
      { name: "key", label: "API Key" },
      { name: "secret", label: "Secret Key" },
      { name: "passphrase", label: "Passphrase" },
    ],
    sign: async (key, at, r) => ({
      "OK-ACCESS-KEY": key.key!,
      "OK-ACCESS-SIGN": await hmac(key.secret!, at + r.method + r.path + r.body),
      "OK-ACCESS-TIMESTAMP": at,
      "OK-ACCESS-PASSPHRASE": key.passphrase!,
    }),
  },
};
