// The signer names every item, key request and registration by this code in its Telegram
// messages (apps/signer/src/shortcode.ts); the console shows the same code so a human can
// match the two. Vectors: contracts/vectors/short_code.json.
import { base58, hex } from "@scure/base";

/** The id's 32 bytes in Base58 (Bitcoin alphabet), first 8 characters. */
export function shortCode(idHex: string): string {
  if (!/^[0-9a-f]{64}$/.test(idHex)) throw new Error("an id is 64 lowercase hex characters");
  return base58.encode(hex.decode(idHex)).slice(0, 8);
}

/** `#128 7Hq3vKxP`: character for character the first line of the signer's digest. */
export const signerLine = (nonce: number, code: string) => `#${nonce} ${code}`;
