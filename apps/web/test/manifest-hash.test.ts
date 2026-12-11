// The browser recomputes manifest and code bundle hashes before a passkey signs; it must
// reproduce the shared vectors exactly.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { itemHash } from "../src/lib/item-hash";

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/vectors/${name}`, import.meta.url), "utf8"));

describe("hashes the browser recomputes", () => {
  it.each(read("manifest.json").valid as { name: string; manifest: any; hash: string }[])(
    "manifest: $name",
    async (c) => expect(await itemHash(c.manifest)).toBe(c.hash),
  );
  it.each(read("code_bundle.json").valid as { name: string; bundle: any; hash: string }[])(
    "code bundle: $name",
    async (c) => expect(await itemHash(c.bundle)).toBe(c.hash),
  );
  it.each(read("registration.v2.json").valid as { name: string; registration: any }[])(
    "registration: $name",
    async (c) => expect(await itemHash(c.registration.body)).toBe(c.registration.id),
  );
  it.each(read("library_key.json").valid as { name: string; request: any }[])(
    "library key: $name",
    async (c) => expect(await itemHash(c.request.body)).toBe(c.request.id),
  );
  it.each(read("key_binding.json").valid as { name: string; binding: any }[])(
    "key binding: $name",
    async (c) => expect(await itemHash(c.binding.body)).toBe(c.binding.id),
  );
});
