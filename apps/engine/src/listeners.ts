// Who hears of what, all of it: a state that changed is said once by the store, and here stands what
// follows from it for others, a line each: which machine, who, which of its changes, what then. Three hear nearly everything: the pages are told how it is now, the owner
// what they should know, a strategy what came of its orders. What a machine does itself is not here,
// nor what must be asked before something is done, as whether an order may be sent at all.
import type { Message } from "@sunshine/shared/records";
import { numbered } from "@sunshine/shared/versions";
import { readPackage } from "@sunshine/strategy/package";
import type { Engine } from "./app.ts";
import { CREATED, type Change } from "./store/bus.ts";
import { endOf } from "./orders/orders.ts";

const KIND = { open: "开仓", close: "平仓" };
/** Every change of the machine. */
const ALWAYS = {};

export function listen(engine: Engine): void {
  const { store, notices, keys, versions, orders, runs } = engine;
  const { bus } = store;
  const run = (id: string) => store.the("strategyRun", id);
  const nameOf = (id: string): string => run(id).data.manifest.name;

  // The pages.

  bus.on("order", "pages", ALWAYS, ({ thing }) => orders.report(thing));
  bus.on("strategyRun", "pages", ALWAYS, ({ thing }) => runs.report(thing));
  bus.on("opensSwitch", "pages", ALWAYS, ({ thing }) => runs.report(run(thing.id)));
  bus.on("strategyHealth", "pages", ALWAYS, ({ thing }) => runs.report(run(thing.id)));
  bus.on("packageVersion", "pages", ALWAYS, ({ thing }) => versions.report(thing));
  bus.on("exchangeKey", "pages", ALWAYS, ({ thing, event }) => {
    // One the exchange has not said anything of is no key yet.
    if (event === CREATED) return;
    keys.report(thing);
    for (const on of runs.onKey(thing.id)) runs.report(on);
  });
  bus.on("keyUse", "pages", ALWAYS, ({ thing }) => {
    keys.report(store.the("exchangeKey", thing.id));
  });
  bus.on("emergencyStop", "pages", ALWAYS, () => engine.report());
  // Its run did not move, and is of another version now: once that is stored.
  bus.after("packageVersion", "pages", { effect: "switchPage" }, ({ thing }) => {
    runs.report(run(thing.data.package));
  });

  // The strategies, and what the owner's switches do to their orders.

  bus.on("order", "its strategy", { effect: "tellStrategy" }, ({ thing }) => {
    runs.heard(thing.data.strategy, endOf(thing));
  });
  bus.on("opensSwitch", "orders", { effect: "withdrawUnsignedOpens" }, ({ thing }) => {
    orders.withdraw({ strategy: thing.id, kind: "open" }, "你暂停了开仓");
  });
  bus.on("emergencyStop", "orders", { event: "STOP" }, () => orders.stopped());
  bus.on("emergencyStop", "orders", { event: "LIFT" }, () => orders.lifted());
  // A version of which only the page differs stops nothing that runs: that is `switchPage`.
  const SWITCHED = { effect: "switchRun" };
  bus.on("packageVersion", "orders", SWITCHED, ({ thing }) => {
    orders.withdraw({ strategy: thing.data.package }, "策略换了版本");
  });
  bus.after("packageVersion", "its strategy", SWITCHED, ({ thing }) => {
    runs.switched(thing.data.package);
  });

  // The owner.

  type Tone = Message["tone"];
  const sayOrder = (thing: Change<"order">["thing"], tone: Tone, what: string, more: string[]) => {
    const { strategy, why } = thing.data;
    const path = `/orders/${thing.id}`;
    // Only what is new to the owner comes with the strategy's reason.
    const text = what === "待签名" ? why : "";
    notices.say("order", {
      ...{ tone, what: `${KIND[thing.data.kind]}${what}`, of: nameOf(strategy), lines: more },
      quote: text ? { from: "策略的说明，平台没有核对", text } : null,
      open:
        tone === "sign"
          ? { label: "去签名", path: `${path}?sign=true` }
          : { label: "看订单", path },
    });
  };
  bus.on("order", "owner", { event: CREATED }, ({ thing }) => {
    sayOrder(thing, "sign", "待签名", thing.data.lines);
  });
  bus.on("order", "owner", { effect: "askForSignature" }, ({ thing }) => {
    sayOrder(thing, "sign", "要再签一次", [thing.data.title, "上一次没有成交"]);
  });
  bus.on("order", "owner", { event: "EXPIRED" }, ({ thing }) => {
    sayOrder(thing, "bad", "单过期作废", [thing.data.title, "一直没有签名"]);
  });
  bus.on("order", "owner", { event: "NO_ANSWER" }, ({ thing, from }) => {
    if (from === thing.state) return;
    const lines = [thing.data.title, "交易所没有回复。引擎在查询，不会重发"];
    sayOrder(thing, "bad", "单还没有结果", lines);
  });
  bus.on("order", "owner", { effect: "notify", to: "filled" }, ({ thing }) => {
    sayOrder(thing, "good", "已成交", [thing.data.title, thing.data.fill]);
  });
  bus.on("order", "owner", { effect: "notify", to: "unfilled" }, ({ thing }) => {
    sayOrder(thing, "note", "没有成交", [thing.data.title, thing.data.note]);
  });
  bus.on("orderReminder", "owner", { effect: "tellOwnerLate" }, ({ thing }) => {
    const order = store.the("order", thing.id);
    sayOrder(order, "bad", "单一直没有结果", [order.data.title, "请去交易所看一下。引擎不会重发"]);
  });

  bus.on("strategyFalls", "owner", { to: "fell" }, ({ thing: { id } }) => {
    runs.trouble(id, { what: "挂了", of: nameOf(id), lines: ["引擎正在重启它"] }, `down:${id}`);
  });
  bus.on("strategyFalls", "owner", { to: "keepsFalling" }, ({ thing: { id } }) => {
    runs.trouble(id, { what: "重启后还是会挂", of: nameOf(id), lines: ["引擎会继续重试"] });
  });
  bus.on("faultNotice", "owner", { effect: "notify" }, ({ thing: { id } }) => {
    const said = { what: "代码出错了", of: nameOf(id), lines: ["日志里有详情"] };
    runs.trouble(id, said, `error:${id}`);
  });

  const numberOf = (thing: Change<"packageVersion">["thing"]): string =>
    numbered({ release: versions.release(thing), draft: versions.round(thing) });
  bus.on("packageVersion", "owner", { event: CREATED }, ({ thing }) => {
    const p = store.package(thing.id)!;
    const read = readPackage(p.files);
    // One that cannot be read is turned away at once, and only its author hears why.
    if (!read.ok) return;
    notices.say("code", {
      ...{
        tone: "review",
        what: "待审核",
        of: `${read.manifest.name} ${numberOf(thing)}`,
        lines: [],
      },
      quote: { from: `${p.author} 的说明`, text: p.note },
      open: { label: "去审核", path: `/versions/${thing.id}` },
    });
  });
  const saySwitch = (thing: Change<"packageVersion">["thing"], what: string, lines: string[]) => {
    const of = versions.manifest(thing.id).name;
    const open = { label: "看策略", path: `/strategies/${thing.data.package}` };
    notices.say("strategy", { tone: "note", of, quote: null, what, lines, open });
  };
  bus.on("packageVersion", "owner", SWITCHED, ({ thing }) => {
    saySwitch(thing, `已切换到${numberOf(thing)}`, []);
  });
  bus.on("packageVersion", "owner", { effect: "switchPage" }, ({ thing }) => {
    saySwitch(thing, `已换上${numberOf(thing)}的展示`, ["它没有重启"]);
  });

  bus.on("exchangeKey", "owner", { effect: "notify" }, ({ thing }) => {
    const { name, reason } = thing.data;
    const names = runs.withKey(thing.id).join("、");
    notices.say("key", {
      ...{ tone: "bad", what: "不能用了", of: `${keys.word(thing)}密钥“${name}”`, quote: null },
      lines: [reason, names && `${names} 要换一把才能继续下单`],
      open: { label: "去看密钥", path: "/keys" },
    });
  });
  bus.on("keyUse", "owner", { effect: "notify" }, ({ thing }) => {
    const idle = keys.idle(thing.id);
    if (idle === null) return;
    const key = store.the("exchangeKey", thing.id);
    const of = `${keys.word(key)}密钥“${key.data.name}”`;
    notices.say("key", {
      ...{ tone: "bad", what: "快被停用", of, quote: null },
      lines: [`已经 ${idle.days} 天没用了，满 ${idle.most} 天交易所会停用它`, "用一次，就能继续用"],
      open: { label: "去用一次", path: `/keys?use=${thing.id}` },
    });
  });

  const alert = { of: "", quote: null, open: null };
  bus.on("emergencyStop", "owner", { event: "STOP" }, () => {
    const lines = ["不再发送任何订单，直到你解除"];
    notices.say("alert", { ...alert, tone: "bad", what: "引擎已紧急停止", lines });
  });
  bus.on("emergencyStop", "owner", { event: "LIFT" }, () => {
    notices.say("alert", { ...alert, tone: "note", what: "引擎已解除紧急停止", lines: [] });
  });
}
