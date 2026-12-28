import canonicalize from "canonicalize";

export type Bytes = Uint8Array<ArrayBuffer>;

export const utf8 = (text: string): Bytes => new TextEncoder().encode(text) as Bytes;

export const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function fromBase64Url(text: string): Bytes {
  const s = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export const sha256 = async (bytes: Bytes): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

/** A value's RFC 8785 encoding. */
export function canonical(value: unknown): string {
  const text = canonicalize(value);
  if (text === undefined) throw new Error("not a JSON value");
  return text;
}
/** SHA-256 of it. */
export const hashOf = async (value: unknown): Promise<Bytes> => sha256(utf8(canonical(value)));

/** 256 random bits, for a credential shown once. */
export const newSecret = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export const secretHash = async (secret: string): Promise<string> =>
  hex(await sha256(utf8(secret)));
