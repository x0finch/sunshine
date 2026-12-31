// While a trade key is typed or opened nothing of a strategy is on the page.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { alone, isAlone, whenAlone } from "../src/alone.ts";
import { type Page, phone } from "./phone.ts";

let page: Page;
beforeEach(() => ({ page } = phone("header", "iframe", "main", "iframe", "iframe", "footer")));
afterEach(() => vi.unstubAllGlobals());

describe("being alone on the page", () => {
  it("takes every frame away and leaves the console's own page", () => {
    const free = alone();
    expect(page.tags).toEqual(["header", "main", "footer"]);
    free();
  });

  it("lets no frame come until it is given up", () => {
    expect(isAlone()).toBe(false);
    const free = alone();
    expect(isAlone()).toBe(true);
    free();
    expect(isAlone()).toBe(false);
  });

  it("lasts as long as anyone holds it: a sheet over a sheet", () => {
    const first = alone();
    const second = alone();
    first();
    expect(isAlone()).toBe(true);
    second();
    expect(isAlone()).toBe(false);
  });

  it("is given up once by each: who lets go twice does not let go for another", () => {
    const first = alone();
    const second = alone();
    first();
    first();
    expect(isAlone()).toBe(true);
    second();
  });

  it("takes away a frame that came meanwhile when it is asked for again", () => {
    const first = alone();
    page.add("iframe");
    const second = alone();
    expect(page.tags).toEqual(["header", "main", "footer"]);
    first();
    second();
  });

  it("tells who showed a frame that it is gone, for as long as they listen", () => {
    const told = vi.fn<() => void>();
    const stop = whenAlone(told);
    alone()();
    expect(told).toHaveBeenCalledTimes(1);
    stop();
    alone()();
    expect(told).toHaveBeenCalledTimes(1);
  });
});
