// What the console takes from a strategy's page. The page can say anything, so only what is one of
// the few requests is heard, cut to size, and nothing rides along with it.
import { heard } from "@sunshine/page/words";
import { describe, expect, it } from "vite-plus/test";

describe("what a strategy's page says", () => {
  it("is dropped when it is no message at all", () => {
    for (const said of [null, undefined, "ready", 7, true, [], [{ says: "ready" }]])
      expect(heard(said)).toBeNull();
  });
  it("is dropped when it says none of the things a page may say", () => {
    for (const says of [undefined, "", "READY", "navigate", "sign", "__proto__", 1, { a: 1 }])
      expect(heard({ says })).toBeNull();
  });
  it("that it is ready or was refused is heard, and nothing that came with it", () => {
    expect(heard({ says: "ready", page: "<script>", name: "approve" })).toEqual({ says: "ready" });
    expect(heard({ says: "refused", height: 9 })).toEqual({ says: "refused" });
  });
  it("an answer to a ping is heard with its number only", () => {
    expect(heard({ says: "pong", ping: 3, more: 1 })).toEqual({ says: "pong", ping: 3 });
    expect(heard({ says: "pong" })).toBeNull();
    expect(heard({ says: "pong", ping: "3" })).toBeNull();
  });
});

describe("the height a page asks for", () => {
  it("is whole pixels, enough for all of it", () => {
    expect(heard({ says: "height", height: 320.2 })).toEqual({ says: "height", height: 321 });
  });
  it("is never more than twenty thousand pixels, so a page cannot fill the phone without end", () => {
    expect(heard({ says: "height", height: 1e9 })).toEqual({ says: "height", height: 20_000 });
  });
  it("is never less than nothing", () => {
    expect(heard({ says: "height", height: -50 })).toEqual({ says: "height", height: 0 });
  });
  it("is dropped when it is no finite number", () => {
    for (const height of [Infinity, -Infinity, Number.NaN, "300", null, undefined, {}])
      expect(heard({ says: "height", height })).toBeNull();
  });
});

describe("the history a page asks for", () => {
  const ask = { says: "history", ask: 4, field: "funds" };
  it("is heard by its field, its days and the number the answer goes back under", () => {
    expect(heard({ ...ask, days: 7 })).toEqual({ ...ask, days: 7 });
  });
  it("is of thirty days when the page names none it could mean", () => {
    for (const days of [undefined, "many", null, Number.NaN, 0])
      expect(heard({ ...ask, days })).toEqual({ ...ask, days: 30 });
  });
  it("is of ninety days at most and of one at least", () => {
    expect(heard({ ...ask, days: 5000 })).toEqual({ ...ask, days: 90 });
    expect(heard({ ...ask, days: Infinity })).toEqual({ ...ask, days: 90 });
    expect(heard({ ...ask, days: -3 })).toEqual({ ...ask, days: 1 });
  });
  it("is of whole days", () => {
    expect(heard({ ...ask, days: 6.6 })).toEqual({ ...ask, days: 7 });
  });
  it("is dropped without a field or a number to answer under", () => {
    expect(heard({ says: "history", ask: 4, days: 7 })).toBeNull();
    expect(heard({ says: "history", field: "funds", days: 7 })).toBeNull();
    expect(heard({ ...ask, field: ["funds"] })).toBeNull();
    expect(heard({ ...ask, ask: "4" })).toBeNull();
  });
});

describe("a button a page asks to have pressed", () => {
  const press = { says: "dispatch", name: "close" };
  it("is heard by its name and what it takes, texts and numbers", () => {
    const input = { share: 50, note: "一半" };
    expect(heard({ ...press, input })).toEqual({ ...press, input });
  });
  it("that takes nothing is heard with nothing", () => {
    expect(heard(press)).toEqual({ ...press, input: {} });
  });
  it("brings nothing along but its name and what it takes", () => {
    const said = { ...press, input: {}, kind: "approve", target: "engine", assertion: "x" };
    expect(heard(said)).toEqual({ ...press, input: {} });
  });
  it("is dropped when its name is none, or longer than forty characters", () => {
    expect(heard({ says: "dispatch" })).toBeNull();
    expect(heard({ says: "dispatch", name: 7 })).toBeNull();
    expect(heard({ says: "dispatch", name: "n".repeat(41) })).toBeNull();
    expect(heard({ says: "dispatch", name: "n".repeat(40) })).not.toBeNull();
  });
  it("is dropped when what it takes is no list of named values", () => {
    for (const input of [[1, 2], "share=50", 50, null])
      expect(heard({ ...press, input })).toBeNull();
  });
  it("is dropped when any value is not a text or a finite number", () => {
    for (const value of [true, null, { n: 1 }, [50], Infinity, Number.NaN, undefined])
      expect(heard({ ...press, input: { share: 50, odd: value } })).toBeNull();
  });
  it("is dropped when a text is longer than two hundred characters", () => {
    expect(heard({ ...press, input: { note: "字".repeat(201) } })).toBeNull();
    expect(heard({ ...press, input: { note: "字".repeat(200) } })).not.toBeNull();
  });
  it("is dropped when it takes more than twenty values", () => {
    const values = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i, i]));
    expect(heard({ ...press, input: values(21) })).toBeNull();
    expect(heard({ ...press, input: values(20) })).not.toBeNull();
  });
});
