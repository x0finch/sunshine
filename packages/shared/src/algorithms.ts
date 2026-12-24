import { utf8, type Bytes } from "./bytes.ts";
import type { VenueRequest } from "./records.ts";

/** A key as it was typed: what `fields` names. */
export type VenueKey = Record<string, string>;
export interface Algorithm {
  name: string;
  /** What the owner types in once. */
  fields: { name: string; label: string }[];
  /** The headers a signed request carries, the one with the time and the one that names the key. */
  headers: readonly string[];
  stamp: string;
  id: string;
  sign: (key: VenueKey, at: string, r: VenueRequest) => Promise<Record<string, string>>;
  /** Tells the venue until when it may take an order signed at this time. */
  deadline: (at: string, seconds: number) => Record<string, string>;
  /** What marks a request as one of demo trading. */
  demo: Record<string, string>;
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

// The fixed set of ways to sign: the phone signs orders with them, the engine what it reads. A
// venue package names one and never brings its own.
export const ALGORITHMS: Record<string, Algorithm> = {
  "okx-hmac-sha256": {
    name: "OKX",
    fields: [
      { name: "key", label: "API Key" },
      { name: "secret", label: "Secret Key" },
      { name: "passphrase", label: "Passphrase" },
    ],
    headers: ["OK-ACCESS-KEY", "OK-ACCESS-SIGN", "OK-ACCESS-TIMESTAMP", "OK-ACCESS-PASSPHRASE"],
    stamp: "OK-ACCESS-TIMESTAMP",
    id: "OK-ACCESS-KEY",
    sign: async (key, at, r) => ({
      "OK-ACCESS-KEY": key.key!,
      "OK-ACCESS-SIGN": await hmac(key.secret!, at + r.method + r.path + r.body),
      "OK-ACCESS-TIMESTAMP": at,
      "OK-ACCESS-PASSPHRASE": key.passphrase!,
    }),
    // OKX does not process an order after this moment, whatever became of the answer.
    deadline: (at, seconds) => ({ expTime: String(Date.parse(at) + seconds * 1000) }),
    demo: { "x-simulated-trading": "1" },
  },
};
