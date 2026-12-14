// A strategy's report as the console shows it (#92): each value by its kind, times in the
// viewer's zone, and a markdown detail that can be no more than bold, code, links and breaks.
import { describe, expect, test } from "vite-plus/test";
import { knows, pieces, valueText } from "@/lib/report";

const NOW = Date.parse("2026-12-14T09:00:00Z");
const TZ = "Asia/Shanghai";

describe("a reported value", () => {
  test.each([
    [{ value: 47214, kind: "price", unit: "USD" }, "47,214 USD"],
    [{ value: 0.228, kind: "percent" }, "22.8%"],
    [{ value: 2, kind: "amount", unit: "BTC" }, "2 BTC"],
    [{ value: 0.00312345, kind: "amount", unit: "BTC" }, "0.00312345 BTC"],
    [{ value: 2.0, kind: "ratio", unit: "倍" }, "2 倍"],
    [{ value: 1200, kind: "count", unit: "张" }, "1,200 张"],
    [{ value: 3 * 86_400 + 4 * 3600, kind: "duration" }, "3 天 4 小时"],
    [{ value: 90, kind: "duration" }, "1 分钟"],
  ] as const)("reads %j as %s", (v, text) => {
    expect(valueText(v, NOW).text).toBe(text);
  });

  test("a profit carries its sign, a loss its minus", () => {
    expect(
      valueText({ value: 0.0031, kind: "amount", unit: "BTC" }, NOW, { signed: true }).text,
    ).toBe("+0.0031 BTC");
    expect(valueText({ value: -0.5, kind: "amount" }, NOW, { signed: true }).text).toBe("-0.5");
  });

  test("a time is Unix seconds, read relative to now in the viewer's zone", () => {
    const at = Date.parse("2026-12-14T12:00:00Z") / 1000;
    expect(valueText({ value: at, kind: "time" }, NOW, { tz: TZ })).toEqual({
      text: "3 小时后",
      exact: "2026年12月14日 20:00",
    });
  });
});

describe("a report's details", () => {
  test("markdown has bold, code, links and line breaks, and a time in the viewer's zone", () => {
    expect(
      pieces(
        "价格**穿过 58,000** 时平仓，见 `close`\n[说明](https://example.com/a) {at: 2026-12-15T09:00:00Z}",
        "markdown",
      ),
    ).toEqual([
      { kind: "text", text: "价格" },
      { kind: "bold", text: "穿过 58,000" },
      { kind: "text", text: " 时平仓，见 " },
      { kind: "code", text: "close" },
      { kind: "break" },
      { kind: "link", text: "说明", href: "https://example.com/a" },
      { kind: "text", text: " " },
      { kind: "time", at: "2026-12-15T09:00:00Z" },
    ]);
  });

  test("plain text keeps its marks as words, and nothing becomes a link but http(s)", () => {
    expect(pieces("**不加粗** {at: 2026-12-15T09:00:00Z}", "plain")).toEqual([
      { kind: "text", text: "**不加粗** " },
      { kind: "time", at: "2026-12-15T09:00:00Z" },
    ]);
    expect(pieces("[点我](javascript:alert(1))", "markdown")).toEqual([
      { kind: "text", text: "[点我](javascript:alert(1))" },
    ]);
  });
});

describe("a report of a version this console does not know", () => {
  test("is shown by its summary only", () => {
    expect(knows({ version: 1, summary: "x" })).toBe(true);
    expect(knows({ version: 2, summary: "x" } as never)).toBe(false);
  });
});
