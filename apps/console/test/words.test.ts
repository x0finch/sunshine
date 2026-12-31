// What the console says of a time, an amount, a strategy and an order, as the owner reads it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  ago,
  date,
  dayBack,
  hour,
  isLate,
  isStopped,
  left,
  orderNow,
  standing,
  STANDING,
  story,
  tone,
  useOf,
} from "@/words";
import { board, strategy } from "./made";

/** The phone's own clock and place: half past three in the afternoon of 30 December 2026. */
const NOW = new Date(2026, 11, 30, 15, 30, 0);
const before = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const after = (seconds: number) => new Date(NOW.getTime() + seconds * 1000).toISOString();
const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("how long ago", () => {
  it("less than a minute is just now", () => {
    expect(ago(before(0))).toBe("刚刚");
    expect(ago(before(59))).toBe("刚刚");
  });
  it("a clock a little ahead of the phone's is just now too", () => {
    expect(ago(after(3))).toBe("刚刚");
  });
  it("under an hour is said in whole minutes that have passed", () => {
    expect(ago(before(MINUTE))).toBe("1 分钟前");
    expect(ago(before(5 * MINUTE + 59))).toBe("5 分钟前");
    expect(ago(before(HOUR - 1))).toBe("59 分钟前");
  });
  it("under a day is said in whole hours", () => {
    expect(ago(before(HOUR))).toBe("1 小时前");
    expect(ago(before(DAY - 1))).toBe("23 小时前");
  });
  it("from a day on is said in whole days", () => {
    expect(ago(before(DAY))).toBe("1 天前");
    expect(ago(before(40 * DAY + HOUR))).toBe("40 天前");
  });
  it("of what is no time says nothing", () => {
    expect(ago("")).toBe("");
    expect(ago("昨天")).toBe("");
  });
});

describe("a day", () => {
  it("of this year is its month and day", () => {
    expect(date(new Date(2026, 2, 5, 9).toISOString())).toBe("3/5");
  });
  it("of another year has the year before it", () => {
    expect(date(new Date(2025, 11, 31, 23).toISOString())).toBe("2025/12/31");
    expect(date(new Date(2027, 0, 1, 0).toISOString())).toBe("2027/1/1");
  });
  it("that cannot be read says nothing", () => {
    expect(date("never")).toBe("");
  });
});

describe("how long is left", () => {
  it("under an hour is minutes and seconds, as a clock shows them", () => {
    expect(left(after(90))).toBe("1:30");
    expect(left(after(5))).toBe("0:05");
    expect(left(after(HOUR - 1))).toBe("59:59");
  });
  it("from an hour on is whole hours", () => {
    expect(left(after(HOUR))).toBe("1 小时");
    expect(left(after(2 * HOUR + 30 * MINUTE))).toBe("2 小时");
  });
  it("of what is past is nothing, never less", () => {
    expect(left(before(30))).toBe("0:00");
  });
  it("counts down as the clock goes", () => {
    const until = after(90);
    vi.advanceTimersByTime(31_000);
    expect(left(until)).toBe("0:59");
  });
});

describe("a moment said aloud", () => {
  it("is the month, the day and the hour of the phone's own place", () => {
    expect(hour(new Date(2026, 11, 30, 15, 20).getTime())).toBe("12 月 30 日 15 点");
    expect(hour(new Date(2026, 0, 2, 0, 59).getTime())).toBe("1 月 2 日 0 点");
  });
});

describe("a day so many days back", () => {
  it("none back is today", () => {
    expect(dayBack(0)).toBe("今天");
  });
  it("is said as its month and day", () => {
    expect(dayBack(1)).toBe("12 月 29 日");
    expect(dayBack(29)).toBe("12 月 1 日");
  });
  it("goes over the end of a month and of a year", () => {
    expect(dayBack(30)).toBe("11 月 30 日");
    vi.setSystemTime(new Date(2027, 0, 1, 8));
    expect(dayBack(1)).toBe("12 月 31 日");
  });
});

describe("the colour of a figure", () => {
  it("is that of a gain for more than nothing", () => {
    expect(tone(0.5)).toBe("text-gain");
    expect(tone("+0.0047 BTC")).toBe("text-gain");
    expect(tone("12")).toBe("text-gain");
  });
  it("is that of a loss for less than nothing, with either minus sign", () => {
    expect(tone(-1)).toBe("text-loss");
    expect(tone("-0.2 BTC")).toBe("text-loss");
    expect(tone("−0.2 BTC")).toBe("text-loss");
  });
  it("is none for nothing, and for what is no figure", () => {
    for (const v of [0, "0 BTC", "-0", "没有", "", null, undefined, true, Number.NaN])
      expect(tone(v)).toBe("text-muted-foreground");
  });
});

describe("the emergency stop", () => {
  it("is on once the engine has it", () => {
    expect(isStopped(board({ engine: { stop: "stopped", sealKey: "", version: "1" } }))).toBe(true);
  });
  it("is not on while it is only pressed: orders may still go out", () => {
    expect(isStopped(board({ stopping: true }))).toBe(false);
  });
  it("is not on before anything is known", () => {
    expect(isStopped()).toBe(false);
    expect(isStopped(board({ engine: null }))).toBe(false);
  });
});

describe("where a strategy stands in the list", () => {
  it("runs when it is on and may open positions", () => {
    expect(standing(strategy(), false)).toBe("running");
  });
  it("is paused when it may not open a position", () => {
    expect(standing(strategy({ opens: "paused" }), false)).toBe("paused");
  });
  it("is paused under the emergency stop, whatever its own switch says", () => {
    expect(standing(strategy(), true)).toBe("paused");
  });
  it("is off when it was taken off, stop or no stop", () => {
    expect(standing(strategy({ state: "off" }), false)).toBe("off");
    expect(standing(strategy({ state: "off", opens: "paused" }), true)).toBe("off");
  });
  it("is said in the three words of the list", () => {
    expect(STANDING).toEqual({ running: "运行中", paused: "暂停中", off: "已下线" });
  });
});

describe("a step of an order's story", () => {
  const step = (event: string, machine = "order") => ({
    ...{ machine, id: "order-1", seq: 1, event, from: "", to: "" },
    at: "2026-12-30T07:30:00.000Z",
  });
  it("names the owner as 你 to himself", () => {
    expect(story(step("SIGNED"), true)).toEqual(["你", "签了名"]);
    expect(story(step("REJECTED"), true)).toEqual(["你", "拒绝"]);
  });
  it("names the owner as 管理员 to a viewer", () => {
    expect(story(step("SIGNED"), false)).toEqual(["管理员", "签了名"]);
    expect(story(step("STOPPED"), false)).toEqual(["管理员", "按下紧急停止，引擎改为查询"]);
  });
  it("names the engine and the exchange the same to anyone", () => {
    for (const owner of [true, false]) {
      expect(story(step("SEND_DONE"), owner)).toEqual(["引擎", "发出订单"]);
      expect(story(step("FILL_FOUND"), owner)).toEqual(["交易所", "成交"]);
      expect(story(step("CANCEL_FOUND"), owner)).toEqual(["交易所", "取消，没有成交"]);
      expect(story(step("REFUSED"), owner)).toEqual(["交易所", "拒绝"]);
      expect(story(step("EXPIRED"), owner)).toEqual(["引擎", "建议单过期"]);
      expect(story(step("WITHDRAWN"), owner)).toEqual(["引擎", "撤回"]);
    }
  });
  it("says that no answer led to asking, not to sending again", () => {
    expect(story(step("NO_ANSWER"), true)).toEqual(["交易所", "没有回复，引擎改为查询"]);
    expect(story(step("RESTARTED"), true)).toEqual(["引擎", "重启，改为查询"]);
  });
  it("says that it may be signed again only once nothing was found filled", () => {
    expect(story(step("NOT_FOUND"), true)).toEqual(["引擎", "确认没有成交，可以重签"]);
  });
  it("of a version is said in the words of a review", () => {
    const of = (event: string) => story(step(event, "packageVersion"), true);
    expect(of("APPROVED")).toEqual(["你", "批准"]);
    expect(of("REJECTED")).toEqual(["你", "拒绝"]);
    expect(of("OTHER_CURRENT")).toEqual(["你", "切换到了别的版本"]);
    expect(of("ROLL_BACK")).toEqual(["你", "回退到这个版本"]);
    expect(of("BANNED")).toEqual(["你", "禁用"]);
    expect(story(step("APPROVED", "packageVersion"), false)).toEqual(["管理员", "批准"]);
  });
  it("that has no words yet is the engine's, by its own name", () => {
    expect(story(step("SOMETHING_NEW"), true)).toEqual(["引擎", "SOMETHING_NEW"]);
    expect(story(step("SIGNED", "packageVersion"), true)).toEqual(["引擎", "SIGNED"]);
  });
});

describe("what a key is for", () => {
  it("the trade key is the one the owner signs orders with", () => {
    expect(useOf("okx", "trade")).toBe("交易，你下单时签名用");
  });
  it("the read-only key is the one the engine asks with", () => {
    expect(useOf("okx", "read")).toBe("只读，引擎查询用");
  });
  it("one the console does not know is taken for one the owner signs with", () => {
    expect(useOf("somewhere", "main")).toBe("main，你下单时签名用");
  });
});

describe("what an order is doing now", () => {
  it("is said for each state after the signature", () => {
    expect(orderNow("recorded", true)).toBe("已签名，引擎正在发送");
    expect(orderNow("sent", true)).toBe("已发出，等交易所回复");
    expect(orderNow("filled", true)).toBe("已成交");
    expect(orderNow("unfilled", true)).toBe("没有成交");
    expect(orderNow("void", true)).toBe("这张单已作废");
  });
  it("without an answer says that it is asked about and not sent again", () => {
    expect(orderNow("checking", true)).toBe("没收到回复。只查询，不重发");
  });
  it("rejected names who rejected it: 你 to the owner, 管理员 to a viewer", () => {
    expect(orderNow("rejected", true)).toBe("你拒绝了这张单");
    expect(orderNow("rejected", false)).toBe("管理员拒绝了这张单");
  });
  it("still waiting for a signature has no such line", () => {
    expect(orderNow("waiting", true)).toBe("");
    expect(orderNow("resign", false)).toBe("");
  });
});

describe("a strategy is late", () => {
  const worked = (seconds: number, state = "running") =>
    strategy({ state, updatedAt: before(seconds) });
  it("once it last worked more than a day ago, not before", () => {
    expect(isLate(worked(DAY), NOW.getTime())).toBe(false);
    expect(isLate(worked(DAY + 1), NOW.getTime())).toBe(true);
  });
  it("never when it was taken off, which gets no call", () => {
    expect(isLate(worked(3 * DAY, "off"), NOW.getTime())).toBe(false);
  });
  it("not when it never worked yet", () => {
    expect(isLate(strategy({ state: "running", updatedAt: "" }), NOW.getTime())).toBe(false);
  });
});
