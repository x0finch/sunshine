// The 8 characters a human compares between the Telegram digest and the console's approval
// page: the item id's 32 bytes in Base58 (Bitcoin alphabet), cut short.
import { base58 } from "@scure/base";

export function shortCode(id: string): string {
  return base58.encode(Buffer.from(id, "hex")).slice(0, 8);
}
