// Who hears of what, all of it: a state that changed is said once by the store, and here stands what
// follows from it for others. Three hear nearly everything: the pages are told how it is now, the owner
// what they should know, a strategy what came of its orders. What a machine does itself is not here,
// nor what must be asked before something is done, as whether an order may be sent at all.
import type { Message } from "@sunshine/shared/records";
import { readPackage } from "@sunshine/shared/package";
import type { Engine } from "./app.ts";
import { CREATED, type Change } from "./bus.ts";
import { endOf } from "./orders.ts";

/** After this many falls in a row the owner hears of it once more. */
const KEEPS_FALLING = 3;
const KIND = { open: "开仓", close: "平仓" };

export function listen(engine: Engine): void {
  const { store, notices, keys, versions, orders, runs } = engine;
  const { bus } = store;
  const run = (id: string) => store.the("strategy_run", id);
  const nameOf = (id: string): string => run(id).data.manifest.name;

  // The pages.

  bus.on("order", "pages", ({ thing }) => orders.report(thing));
  bus.on("strategy_run", "pages", ({ thing }) => runs.report(thing));
  for (const part of ["opens_switch", "strategy_health"] as const)
    bus.on(part, "pages", ({ thing }) => runs.report(run(thing.id)));
  bus.on("package_version", "pages", ({ thing }) => versions.report(thing));
  bus.on("exchange_key", "pages", ({ thing, event }) => {
    // One the exchange has not said anything of is no key yet.
    if (event === CREATED) return;
    keys.report(thing);
    for (const on of runs.onKey(thing.id)) runs.report(on);
  });
  bus.on("key_use", "pages", ({ thing }) => keys.report(store.the("exchange_key", thing.id)));
  bus.on("emergency_stop", "pages", () => engine.report());

  // The strategies, and what the owner's switches do to their orders.

  bus.on("order", "its strategy", ({ thing, effects }) => {
    if (effects.includes("tell_strategy")) runs.heard(thing.data.strategy, endOf(thing));
  });
  bus.on("opens_switch", "orders", ({ thing, effects }) => {
    if (!effects.includes("withdraw_unsigned_opens")) return;
    const who = thing.data.by === "strategy" ? "策略" : "你";
    orders.withdraw({ strategy: thing.id, kind: "open" }, `${who}暂停了开仓`);
  });
  bus.on("emergency_stop", "orders", ({ event }) => {
    if (event === "STOP") orders.stopped();
    if (event === "LIFT") orders.lifted();
  });
  const switches = ({ thing, effects }: Change<"package_version">): boolean =>
    effects.includes("switch_run") && !thing.data.page_only;
  bus.on("package_version", "orders", (change) => {
    if (switches(change)) orders.withdraw({ strategy: change.thing.data.package }, "策略换了版本");
  });
  bus.after("package_version", "its strategy", (change) => {
    if (switches(change)) runs.switched(change.thing.data.package);
  });

  // The owner.

  bus.on("order", "owner", ({ thing, event, from, effects }) => {
    const { title, lines, why, note, fill, strategy } = thing.data;
    const kind = KIND[thing.data.kind];
    const path = `/orders/${thing.id}`;
    const say = (tone: Message["tone"], what: string, more: string[], text = ""): void =>
      notices.say("order", {
        ...{ tone, what, of: nameOf(strategy), lines: more },
        quote: text ? { from: "策略的说明，平台没有核对", text } : null,
        open:
          tone === "sign"
            ? { label: "去签名", path: `${path}?sign=true` }
            : { label: "看订单", path },
      });
    if (event === CREATED) say("sign", `${kind}待签名`, lines, why);
    if (effects.includes("ask_for_signature"))
      say("sign", `${kind}要再签一次`, [title, "上一次没有成交"]);
    if (event === "EXPIRED") say("bad", `${kind}单过期作废`, [title, "一直没有签名"]);
    if (event === "NO_ANSWER" && from !== thing.state)
      say("bad", `${kind}单还没有结果`, [title, "交易所没有回复。引擎在查询，不会重发"]);
    if (effects.includes("notify"))
      if (thing.state === "filled") say("good", `${kind}已成交`, [title, fill]);
      else say("note", `${kind}没有成交`, [title, note]);
    if (effects.includes("tell_owner_late"))
      say("bad", `${kind}单一直没有结果`, [title, "请去交易所看一下。引擎不会重发"]);
  });

  bus.on("strategy_run", "owner", ({ thing, effects }) => {
    if (!effects.includes("notify")) return;
    // Said when it first falls and once more when it keeps falling, not every time.
    const { manifest, failures } = thing.data;
    const { id } = thing;
    const of = manifest.name;
    if (failures === 0)
      runs.trouble(id, { what: "挂了", of, lines: ["引擎正在重启它"] }, `down:${id}`);
    else if (failures === KEEPS_FALLING)
      runs.trouble(id, { what: "重启后还是会挂", of, lines: ["引擎会继续重试"] });
  });

  bus.on("opens_switch", "owner", ({ thing, event }) => {
    const { by, reason = "" } = thing.data;
    if (event !== "PAUSE" || by !== "strategy") return;
    notices.say("strategy", {
      ...{ tone: "bad", what: "自己暂停了开仓", of: nameOf(thing.id) },
      lines: ["要继续，请在它的页面恢复开仓"],
      quote: { from: "策略说的，平台没有核对", text: reason },
      open: { label: "看策略", path: `/strategies/${thing.id}` },
    });
  });

  bus.on("package_version", "owner", ({ thing, event, effects }) => {
    const p = store.package(thing.id)!;
    if (event === CREATED) {
      const read = readPackage(p.files);
      // One that cannot be read is turned away at once, and only its author hears why.
      if (!read.ok) return;
      notices.say("code", {
        ...{ tone: "review", what: "待审核", of: `${read.manifest.name} 第 ${p.n} 版`, lines: [] },
        quote: { from: `${p.author} 的说明`, text: p.note },
        open: { label: "去审核", path: `/versions/${thing.id}` },
      });
    }
    if (!effects.includes("switch_run")) return;
    const { page_only: pageOnly, package: strategy } = thing.data;
    notices.say("strategy", {
      ...{ tone: "note", of: versions.manifest(thing.id).name, quote: null },
      what: pageOnly ? `已换上第 ${p.n} 版的展示` : `已切换到第 ${p.n} 版`,
      lines: pageOnly ? ["它没有重启"] : [],
      open: { label: "看策略", path: `/strategies/${strategy}` },
    });
  });

  bus.on("exchange_key", "owner", ({ thing, effects }) => {
    if (!effects.includes("notify")) return;
    const { name, reason } = thing.data;
    const names = runs.withKey(thing.id).join("、");
    notices.say("key", {
      ...{ tone: "bad", what: "不能用了", of: `${keys.word(thing)}密钥“${name}”`, quote: null },
      lines: [reason, names && `${names} 要换一把才能继续下单`],
      open: { label: "去看密钥", path: "/keys" },
    });
  });
  bus.on("key_use", "owner", ({ thing, effects }) => {
    const idle = keys.idle(thing.id);
    if (!effects.includes("notify") || idle === null) return;
    const key = store.the("exchange_key", thing.id);
    notices.say("key", {
      ...{
        tone: "bad",
        what: "快被停用",
        of: `${keys.word(key)}密钥“${key.data.name}”`,
        quote: null,
      },
      lines: [`已经 ${idle.days} 天没用了，满 ${idle.most} 天交易所会停用它`, "用一次，就能继续用"],
      open: { label: "去用一次", path: `/keys?use=${thing.id}` },
    });
  });

  bus.on("emergency_stop", "owner", ({ event }) => {
    const rest = { of: "", quote: null, open: null };
    if (event === "STOP")
      notices.say("alert", {
        ...{ ...rest, tone: "bad", what: "引擎已紧急停止" },
        lines: ["不再发送任何订单，直到你解除"],
      });
    if (event === "LIFT")
      notices.say("alert", { ...rest, tone: "note", what: "引擎已解除紧急停止", lines: [] });
  });
}
