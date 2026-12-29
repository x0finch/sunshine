// Who hears of what, all of it: a state that changed is said once by the store, and here stands what
// follows from it for others, a line each: which machine, who, which of its changes, what then. Three hear nearly everything: the pages are told how it is now, the owner
// what they should know, a strategy what came of its orders. What a machine does itself is not here,
// nor what must be asked before something is done, as whether an order may be sent at all.
import type { Message } from "@sunshine/shared/records";
import { readPackage } from "@sunshine/shared/package";
import type { Engine } from "./app.ts";
import { CREATED, type Change } from "./bus.ts";
import { endOf } from "./orders.ts";

const KIND = { open: "开仓", close: "平仓" };
/** Every change of the machine. */
const ALWAYS = {};

export function listen(engine: Engine): void {
  const { store, notices, keys, versions, orders, runs } = engine;
  const { bus } = store;
  const run = (id: string) => store.the("strategy_run", id);
  const nameOf = (id: string): string => run(id).data.manifest.name;

  // The pages.

  bus.on("order", "pages", ALWAYS, ({ thing }) => orders.report(thing));
  bus.on("strategy_run", "pages", ALWAYS, ({ thing }) => runs.report(thing));
  bus.on("opens_switch", "pages", ALWAYS, ({ thing }) => runs.report(run(thing.id)));
  bus.on("strategy_health", "pages", ALWAYS, ({ thing }) => runs.report(run(thing.id)));
  bus.on("package_version", "pages", ALWAYS, ({ thing }) => versions.report(thing));
  bus.on("exchange_key", "pages", ALWAYS, ({ thing, event }) => {
    // One the exchange has not said anything of is no key yet.
    if (event === CREATED) return;
    keys.report(thing);
    for (const on of runs.onKey(thing.id)) runs.report(on);
  });
  bus.on("key_use", "pages", ALWAYS, ({ thing }) => {
    keys.report(store.the("exchange_key", thing.id));
  });
  bus.on("emergency_stop", "pages", ALWAYS, () => engine.report());

  // The strategies, and what the owner's switches do to their orders.

  bus.on("order", "its strategy", { effect: "tell_strategy" }, ({ thing }) => {
    runs.heard(thing.data.strategy, endOf(thing));
  });
  bus.on("opens_switch", "orders", { effect: "withdraw_unsigned_opens" }, ({ thing }) => {
    orders.withdraw({ strategy: thing.id, kind: "open" }, "你暂停了开仓");
  });
  bus.on("emergency_stop", "orders", { event: "STOP" }, () => orders.stopped());
  bus.on("emergency_stop", "orders", { event: "LIFT" }, () => orders.lifted());
  // A version of which only the page differs stops nothing that runs: that is `switch_page`.
  const SWITCHED = { effect: "switch_run" };
  bus.on("package_version", "orders", SWITCHED, ({ thing }) => {
    orders.withdraw({ strategy: thing.data.package }, "策略换了版本");
  });
  bus.after("package_version", "its strategy", SWITCHED, ({ thing }) => {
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
  bus.on("order", "owner", { effect: "ask_for_signature" }, ({ thing }) => {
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
  bus.on("order_reminder", "owner", { effect: "tell_owner_late" }, ({ thing }) => {
    const order = store.the("order", thing.id);
    sayOrder(order, "bad", "单一直没有结果", [order.data.title, "请去交易所看一下。引擎不会重发"]);
  });

  bus.on("strategy_falls", "owner", { to: "fell" }, ({ thing: { id } }) => {
    runs.trouble(id, { what: "挂了", of: nameOf(id), lines: ["引擎正在重启它"] }, `down:${id}`);
  });
  bus.on("strategy_falls", "owner", { to: "keeps_falling" }, ({ thing: { id } }) => {
    runs.trouble(id, { what: "重启后还是会挂", of: nameOf(id), lines: ["引擎会继续重试"] });
  });
  bus.on("fault_notice", "owner", { effect: "notify" }, ({ thing: { id } }) => {
    const said = { what: "代码出错了", of: nameOf(id), lines: ["日志里有详情"] };
    runs.trouble(id, said, `error:${id}`);
  });

  bus.on("package_version", "owner", { event: CREATED }, ({ thing }) => {
    const p = store.package(thing.id)!;
    const read = readPackage(p.files);
    // One that cannot be read is turned away at once, and only its author hears why.
    if (!read.ok) return;
    notices.say("code", {
      ...{ tone: "review", what: "待审核", of: `${read.manifest.name} 第 ${p.n} 版`, lines: [] },
      quote: { from: `${p.author} 的说明`, text: p.note },
      open: { label: "去审核", path: `/versions/${thing.id}` },
    });
  });
  const saySwitch = (thing: Change<"package_version">["thing"], what: string, lines: string[]) => {
    const of = versions.manifest(thing.id).name;
    const open = { label: "看策略", path: `/strategies/${thing.data.package}` };
    notices.say("strategy", { tone: "note", of, quote: null, what, lines, open });
  };
  bus.on("package_version", "owner", SWITCHED, ({ thing }) => {
    saySwitch(thing, `已切换到第 ${store.package(thing.id)!.n} 版`, []);
  });
  bus.on("package_version", "owner", { effect: "switch_page" }, ({ thing }) => {
    saySwitch(thing, `已换上第 ${store.package(thing.id)!.n} 版的展示`, ["它没有重启"]);
  });

  bus.on("exchange_key", "owner", { effect: "notify" }, ({ thing }) => {
    const { name, reason } = thing.data;
    const names = runs.withKey(thing.id).join("、");
    notices.say("key", {
      ...{ tone: "bad", what: "不能用了", of: `${keys.word(thing)}密钥“${name}”`, quote: null },
      lines: [reason, names && `${names} 要换一把才能继续下单`],
      open: { label: "去看密钥", path: "/keys" },
    });
  });
  bus.on("key_use", "owner", { effect: "notify" }, ({ thing }) => {
    const idle = keys.idle(thing.id);
    if (idle === null) return;
    const key = store.the("exchange_key", thing.id);
    const of = `${keys.word(key)}密钥“${key.data.name}”`;
    notices.say("key", {
      ...{ tone: "bad", what: "快被停用", of, quote: null },
      lines: [`已经 ${idle.days} 天没用了，满 ${idle.most} 天交易所会停用它`, "用一次，就能继续用"],
      open: { label: "去用一次", path: `/keys?use=${thing.id}` },
    });
  });

  const alert = { of: "", quote: null, open: null };
  bus.on("emergency_stop", "owner", { event: "STOP" }, () => {
    const lines = ["不再发送任何订单，直到你解除"];
    notices.say("alert", { ...alert, tone: "bad", what: "引擎已紧急停止", lines });
  });
  bus.on("emergency_stop", "owner", { event: "LIFT" }, () => {
    notices.say("alert", { ...alert, tone: "note", what: "引擎已解除紧急停止", lines: [] });
  });
}
