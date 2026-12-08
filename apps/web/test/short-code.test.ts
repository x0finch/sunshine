import { describe, expect, test } from "vite-plus/test";
import { shortCode } from "@/lib/short-code";
import { shortCodes } from "./vectors";

describe("the console names an id by the same short code as the signer", () => {
  test.each(shortCodes)("$id is $short_code", ({ id, short_code }) => {
    expect(shortCode(id)).toBe(short_code);
  });
});
