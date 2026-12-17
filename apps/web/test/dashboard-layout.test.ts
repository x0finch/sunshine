// Where the dashboard's cards sit: a human drags a card and changes its width, the console
// keeps that for each breakpoint, and a card nobody placed takes a default place.
import { describe, expect, test } from "vite-plus/test";
import {
  BAD_LAYOUT,
  BREAKPOINTS,
  COLS,
  MAX_PLACED,
  MIN_W,
  MOVE_CARD,
  RESET_LAYOUT,
  RESIZE_CARD,
  UNMEASURED_ROWS,
  agentCardKey,
  arrange,
  placedOf,
  readPlaced,
  readSave,
  readingOrder,
  rowsOf,
  saveFailed,
  unplaced,
  type GridCard,
  type Placed,
} from "@/lib/dashboard-layout";

const card = (key: string, rows?: number, kind: GridCard["kind"] = "default"): GridCard => ({
  key,
  kind,
  rows,
});
const cell = (items: ReturnType<typeof arrange>, key: string) => {
  const { i: _, ...rest } = items.find((l) => l.i === key)!;
  return rest;
};

describe("a dashboard nobody arranged", () => {
  const cards = [card("A", 30), card("B", 50), card("C", 20), card("D", 10)];

  test("deals the cards into two columns on a wide screen, in the order given, each as tall as its content", () => {
    const lg = arrange("lg", cards, {});
    expect(lg.map((l) => [l.i, l.x, l.y, l.w, l.h])).toEqual([
      ["A", 0, 0, 6, 30],
      ["B", 6, 0, 6, 50],
      ["C", 0, 30, 6, 20],
      ["D", 6, 50, 6, 10],
    ]);
    expect(arrange("md", cards, {}).map((l) => [l.i, l.x, l.y, l.w])).toEqual([
      ["A", 0, 0, 3],
      ["B", 3, 0, 3],
      ["C", 0, 30, 3],
      ["D", 3, 50, 3],
    ]);
    expect(unplaced("lg", cards, {})).toBe(true);
  });

  test("is one column on a phone, where no card can be dragged or resized", () => {
    const sm = arrange("sm", cards, {});
    expect(sm.map((l) => [l.i, l.x, l.y, l.w, l.static])).toEqual([
      ["A", 0, 0, 1, true],
      ["B", 0, 30, 1, true],
      ["C", 0, 80, 1, true],
      ["D", 0, 100, 1, true],
    ]);
    expect(arrange("lg", cards, {}).some((l) => l.static)).toBe(false);
    expect(COLS).toEqual({ lg: 12, md: 6, sm: 1 });
    // react-grid-layout takes a layout above its width: twelve columns from 900 px.
    expect(BREAKPOINTS).toEqual({ lg: 899, md: 719, sm: 0 });
  });

  test("holds a card the browser has not measured at a height that stands in", () => {
    expect(arrange("lg", [card("A")], {})[0]!.h).toBe(UNMEASURED_ROWS);
    // 136 px of content and the 48 px under every card, in rows of 4 px.
    expect(rowsOf(136)).toBe(46);
    expect(rowsOf(137)).toBe(47);
  });
});

describe("a dashboard a human arranged", () => {
  const stored = {
    lg: [
      { key: "B", x: 0, y: 0, w: 8, h: 50 },
      { key: "A", x: 8, y: 0, w: 4, h: 30 },
      { key: "Gone", x: 0, y: 50, w: 6, h: 10 },
    ],
  };

  test("keeps each card where it was put and as wide, and as tall as its content is now", () => {
    const lg = arrange("lg", [card("A", 44, "figures"), card("B", 50)], stored);
    expect(cell(lg, "B")).toEqual({ x: 0, y: 0, w: 8, h: 50, minW: 5 });
    expect(cell(lg, "A")).toEqual({ x: 8, y: 0, w: 4, h: 44, minW: 4 });
    // Until the browser measured it, the height kept with its place.
    expect(cell(arrange("lg", [card("A", undefined, "figures")], stored), "A").h).toBe(30);
    expect(unplaced("lg", [card("A")], stored)).toBe(false);
    expect(unplaced("md", [card("A")], stored)).toBe(true);
  });

  test("puts a newly enabled source or a newly shown card under everything placed", () => {
    const lg = arrange(
      "lg",
      [card("A", 30, "figures"), card("B", 50), card("New", 20), card(agentCardKey("apr"), 12)],
      stored,
    );
    expect(cell(lg, "New")).toMatchObject({ x: 0, y: 50, w: 6, h: 20 });
    expect(cell(lg, "card:apr")).toMatchObject({ x: 6, y: 50, w: 6, h: 12 });
  });

  test("leaves out the place kept for a card that is gone, so the next save drops it", () => {
    const lg = arrange("lg", [card("A", 30, "figures"), card("B", 50)], stored);
    expect(lg.map((l) => l.i)).toEqual(["A", "B"]);
    expect(placedOf(lg).map((p) => p.key)).not.toContain("Gone");
  });

  test("never draws a card narrower than its kind is drawn whole", () => {
    const narrow = { lg: [{ key: "P", x: 10, y: 0, w: 2, h: 40 }] };
    expect(cell(arrange("lg", [card("P", 40, "positions")], narrow), "P")).toEqual({
      x: 6,
      y: 0,
      w: 6,
      h: 40,
      minW: 6,
    });
    for (const kind of Object.keys(MIN_W) as GridCard["kind"][]) {
      expect(MIN_W[kind].lg).toBeGreaterThanOrEqual(4);
      expect(MIN_W[kind].lg).toBeLessThanOrEqual(6);
      expect(MIN_W[kind].md).toBe(3);
    }
  });

  test("reads the cards on a narrower screen in the order they were arranged on the wide one", () => {
    const cards = [card("A"), card("New"), card("B")];
    expect(readingOrder(cards, stored).map((c) => c.key)).toEqual(["B", "A", "New"]);
    expect(readingOrder(cards, {}).map((c) => c.key)).toEqual(["A", "New", "B"]);
    expect(arrange("sm", readingOrder(cards, stored), stored).map((l) => l.i)).toEqual([
      "B",
      "A",
      "New",
    ]);
  });

  test("a default card and a proposed card of the same id keep separate places", () => {
    expect(agentCardKey("Collars-001")).toBe("card:Collars-001");
    const both = { lg: [{ key: "card:X", x: 6, y: 0, w: 6, h: 10 }] };
    const lg = arrange("lg", [card("X", 10), card("card:X", 10, "line")], both);
    expect(cell(lg, "card:X").x).toBe(6);
    expect(cell(lg, "X").y).toBe(10);
  });
});

describe("a layout sent to be kept", () => {
  const item: Placed = { key: "Collars-001", x: 0, y: 0, w: 6, h: 46 };

  test("is kept for a breakpoint a human arranges, as whole cells inside its columns", () => {
    const items = [item, { key: "card:apr", x: 6, y: 0, w: 6, h: 30 }];
    expect(readSave({ breakpoint: "lg", items })).toEqual({ breakpoint: "lg", items });
    expect(readSave({ breakpoint: "md", items: [{ ...item, w: 3 }] })?.breakpoint).toBe("md");
    expect(readSave({ breakpoint: "lg", items: [] })).toEqual({ breakpoint: "lg", items: [] });
  });

  test("is refused when it is not one", () => {
    const refused = (items: unknown, breakpoint: unknown = "lg") =>
      expect(readSave({ breakpoint, items })).toBeNull();
    refused([item], "sm");
    refused([item], "xl");
    refused("[]");
    refused([{ ...item, w: 13 }]);
    refused([{ ...item, x: 7 }]);
    refused([{ ...item, w: 7 }], "md");
    refused([{ ...item, x: 4, w: 3 }], "md");
    refused([{ ...item, x: -1 }]);
    refused([{ ...item, w: 0 }]);
    refused([{ ...item, h: 0 }]);
    refused([{ ...item, y: 10_001 }]);
    refused([{ ...item, y: 1.5 }]);
    refused([{ ...item, h: "46" }]);
    refused([{ ...item, key: "a b" }]);
    refused([{ ...item, key: "card:" }]);
    refused([{ ...item, extra: 1 }]);
    refused([{ key: "A", x: 0, y: 0, w: 6 }]);
    refused([item, item]);
    refused([null]);
    refused(Array.from({ length: MAX_PLACED + 1 }, (_, n) => ({ ...item, key: `K${n}` })));
    expect(readSave(null)).toBeNull();
    expect(
      readPlaced(
        Array.from({ length: MAX_PLACED }, (_, n) => ({ ...item, key: `K${n}` })),
        "lg",
      ),
    ).toHaveLength(MAX_PLACED);
  });
});

test("what the dashboard's grid says is Chinese", () => {
  expect(MOVE_CARD).toBe("拖动标题栏移动卡片");
  expect(RESIZE_CARD).toBe("拖动调整卡片宽度");
  expect(RESET_LAYOUT).toBe("恢复默认布局");
  expect(BAD_LAYOUT).toBe("布局的格式不对");
  expect(saveFailed("数据库暂时无法访问，请稍后再试")).toBe(
    "布局没有保存：数据库暂时无法访问，请稍后再试",
  );
});
