// The browser recomputes an item's id from its body before the passkey signs it, so a page
// or server that shows one order and asks to sign another is caught here.
import canonicalize from "canonicalize";

export async function itemHash(body: Record<string, unknown>): Promise<string> {
  const text = canonicalize(body);
  if (text === undefined) throw new Error("body cannot be encoded");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBase64Url(hex: string): string {
  const bytes = new Uint8Array(hex.match(/../g)?.map((h) => parseInt(h, 16)) ?? []);
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
