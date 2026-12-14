// When things happened, as the run pages show them.
import { describe, expect, test } from "vite-plus/test";
import { stamp, when } from "@/lib/run-history";
import { titleOf } from "@/lib/titles";

describe("a history row's time", () => {
  test("is the date and time to the second on Vancouver's clock", () => {
    // June: Vancouver is UTC-7.
    expect(stamp("2026-06-15T10:00:05Z")).toBe("06-15 03:00:05");
    expect(stamp("2026-06-15T06:59:59Z")).toBe("06-14 23:59:59");
  });

  test("follows the zone it is given", () => {
    expect(stamp("2026-01-15T17:04:00Z", "America/New_York")).toBe("01-15 12:04:00");
  });
});

describe("the order timeline", () => {
  test("has its own title", () => {
    expect(titleOf("/run/a/orders")).toBe("订单和回执");
    expect(titleOf("/run/a")).toBe("策略运行");
  });
});

describe("when something happened, on the run pages (#72 common)", () => {
  // 18:00 UTC on 06-15 is 11:00 in Vancouver (UTC-7).
  const now = Date.parse("2026-06-15T18:00:00Z");
  test.each([
    ["2026-06-15T17:59:30Z", "刚刚"],
    ["2026-06-15T17:18:00Z", "42 分钟前"],
    ["2026-06-15T16:42:00Z", "09:42"],
    ["2026-06-15T06:30:00Z", "06-14 23:30"],
  ])("%s reads %s", (iso, words) => expect(when(iso, now)).toBe(words));
});
