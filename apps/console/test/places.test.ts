// The four places of the bar, and the picture an iPhone shows while the app starts.
import { describe, expect, it } from "vite-plus/test";
import { LAUNCH_SCREENS, launchFile } from "@/launch";
import { isPlace, PLACES } from "@/places";

describe("a place of the bar", () => {
  it("is one of the four: orders, overview, notices and settings", () => {
    expect([...PLACES].sort()).toEqual(["/", "/notices", "/orders", "/settings"]);
    for (const path of PLACES) expect(isPlace(path)).toBe(true);
  });
  it("is not a page under one, nor a page before one is let in", () => {
    for (const path of ["/orders/7", "/keys", "/login", "/setup", "/invite", ""])
      expect(isPlace(path)).toBe(false);
  });
});

describe("the picture shown while the app starts", () => {
  it("is named by the screen's size in pixels and by the look", () => {
    // An iPhone 14: 390 by 844 points, three pixels to a point.
    expect(launchFile(390, 844, 3, "dark")).toBe("/launch/1170x2532-dark.png");
    expect(launchFile(375, 667, 2, "light")).toBe("/launch/750x1334-light.png");
  });
  it("is another for each screen listed and each look", () => {
    const names = LAUNCH_SCREENS.flatMap(([w, h, dpr]) => [
      launchFile(w, h, dpr, "light"),
      launchFile(w, h, dpr, "dark"),
    ]);
    expect(new Set(names).size).toBe(2 * LAUNCH_SCREENS.length);
  });
});
