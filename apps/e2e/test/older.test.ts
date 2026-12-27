// One of the older form, from before reducers: with ui.json and a tick. None is submitted any more, and
// those the owner runs go on as they did.
import { readFileSync } from "node:fs";
import { hashOf, hex } from "@sunshine/shared/bytes";
import { expect, it } from "vite-plus/test";
import { drill, fast } from "../src/drill.ts";
import { example } from "../src/people.ts";

const old = (file: string) =>
  readFileSync(new URL(`../../engine/test/older/vol-watch/${file}`, import.meta.url), "utf8");
/** A chart of its own, as an option seller had it. */
const PAYOFF = {
  type: "Chart",
  visible: {
    $state: "/report/payoff",
  },
  props: {
    title: "到期盈亏",
    height: 340,
    option: {
      xAxis: {
        type: "value",
        min: {
          $state: "/report/payoff/least",
        },
        max: {
          $state: "/report/payoff/most",
        },
        axisLabel: {
          customValues: {
            $state: "/report/payoff/ticks",
          },
        },
      },
      yAxis: {
        type: "time",
        min: {
          $state: "/report/payoff/low",
        },
        max: {
          $state: "/report/payoff/high",
        },
        axisLabel: {
          show: false,
        },
      },
      tooltip: {
        formatter: "{b}",
        axisPointer: {
          axis: "y",
          lineStyle: {
            color: "title",
            type: "solid",
          },
        },
      },
      series: [
        {
          type: "line",
          showSymbol: false,
          data: {
            $state: "/report/payoff/gain",
          },
          lineStyle: {
            color: "gain",
            width: 2.5,
          },
          itemStyle: {
            color: "gain",
          },
          areaStyle: {
            color: "gain",
            opacity: 0.2,
            origin: 0,
          },
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: {
              color: "faint",
              type: "dashed",
            },
            label: {
              formatter: "{b}",
              color: "foreground",
              fontSize: 13,
            },
            data: {
              $state: "/report/payoff/marks",
            },
          },
        },
        {
          type: "line",
          showSymbol: false,
          data: {
            $state: "/report/payoff/loss",
          },
          lineStyle: {
            color: "loss",
            width: 2.5,
          },
          itemStyle: {
            color: "loss",
          },
          areaStyle: {
            color: "loss",
            opacity: 0.2,
            origin: 0,
          },
        },
        {
          type: "scatter",
          silent: true,
          symbolSize: 12,
          z: 5,
          tooltip: {
            show: false,
          },
          itemStyle: {
            color: "title",
            opacity: 1,
            borderColor: "background",
            borderWidth: 2,
          },
          data: {
            $state: "/report/payoff/now",
          },
        },
      ],
    },
  },
};

function package_(): Record<string, string> {
  const page = JSON.parse(old("ui.json"));
  page.elements.actions.children = ["buttons"];
  // A chart of a strategy's own, as the option seller has it.
  page.elements.payoff = PAYOFF;
  page.elements.now.children.push("payoff");
  const at = (price: number, gain: number) => ({ value: [gain, price], name: `到期价 ${price}` });
  const mark = (yAxis: number, name: string) => ({
    ...{ yAxis, name },
    label: { position: "insideStartTop", distance: [0, 4] },
  });
  const payoff = {
    ...{ low: 46_000, high: 57_000, least: -0.09, most: 0.05, ticks: [0, 0.035] },
    gain: [at(46_000, 0.035), at(48_000, 0.035), at(51_000, 0.035), at(52_850, 0)],
    loss: [at(52_850, 0), at(55_000, -0.038), at(57_000, -0.07)],
    marks: [mark(52_850, "52,850 开始亏"), mark(51_000, "51,000 行权价")],
    now: [[0.0068, 49_311]],
  };
  const code = old("strategy.ts");
  const says = "ctx.report({";
  const files: Record<string, string> = {};
  files["strategy.ts"] = code.replace(says, `${says} payoff: ${JSON.stringify(payoff)},`);
  page.elements.buttons = { type: "Row", props: { justify: "end" }, children: ["check"] };
  return {
    ...files,
    "manifest.json": JSON.stringify({ ...JSON.parse(old("manifest.json")), every: 2 }),
    "ui.json": JSON.stringify(page),
  };
}

const d = drill(
  () => Promise.resolve(),
  async () => {
    const files = package_();
    const text = JSON.stringify(files).replaceAll("'", "''");
    return `INSERT INTO versions (id, package, type, n, hash, author, base, note, files, created_at, state)
      VALUES ('vol-watch@1', 'vol-watch', 'strategy', 1, '${hex(await hashOf(files))}', 'claude', '', '以前的写法', '${text}', '${new Date().toISOString()}', 'submitted')`;
  },
);

it("one of the older form still runs, and its page and its button are drawn", async () => {
  await d.owner.approve("vol-watch@1");
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("BTC 平值波动率");
  await d.owner.page.getByRole("img", { name: "BTC 隐含波动率" }).waitFor();
  await d.owner.done("马上检查", "确定");
  await d.shot(d.owner, "phone-older");
  // A row of buttons stands where the strategy says.
  const check = (await d.owner.page.getByRole("button", { name: "马上检查" }).boundingBox())!;
  expect(Math.round(d.owner.page.viewportSize()!.width - check.x - check.width)).toBe(20);
});

it("a finger held on a strategy's own chart reads it, and a swipe over it scrolls the page", async () => {
  await d.owner.go("/strategies/vol-watch");
  const { page } = d.owner;
  const chart = page.getByRole("img", { name: "到期盈亏" });
  await chart.scrollIntoViewIfNeeded();
  await d.shot(d.owner, "phone-payoff");
  const box = (await chart.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  // Never detached: the page would lose its passkey.
  const finger = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", to?: number) =>
    finger.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: to === undefined ? [] : [{ x, y: to }],
    });
  const scrolled = () => page.evaluate(() => scrollY);
  // What is drawn of it, wherever the page stands: the bar at the bottom may lie over it.
  const drawn = () =>
    chart.evaluate((e) => [...e.querySelectorAll("canvas")].map((c) => c.toDataURL()).join());
  const [rest, top] = [await drawn(), await scrolled()];

  await touch("touchStart", y);
  await expect.poll(drawn).not.toBe(rest);
  const first = await drawn();
  for (const n of [10, 20, 40, 60]) await touch("touchMove", y - n);
  await expect.poll(drawn).not.toBe(first);
  await d.shot(d.owner, "phone-payoff-held");
  expect(await scrolled()).toBe(top);
  await touch("touchEnd");
  await expect.poll(drawn).toBe(rest);

  await touch("touchStart", y);
  for (const n of [10, 20, 40, 60, 80]) await touch("touchMove", y - n);
  await touch("touchEnd");
  await expect.poll(scrolled).toBeGreaterThan(top);
  expect(await drawn()).toBe(rest);
});

it("no other comes in, and a reducer takes its place with its parameters kept", async () => {
  await expect(d.agent.submit(package_(), "再来一个旧写法", "vol-watch@1")).rejects.toThrow(
    "older form",
  );
  await d.owner.pick("超过多少提醒", "75%");
  await d.owner.press("签名确认");
  await d.owner.sees("参数已修改");
  await d.agent.submit(example("vol-watch", fast(2)), "换成新的写法", "vol-watch@1");
  await d.owner.go("/versions/vol-watch@2");
  await d.owner.sees("改了交易代码");
  await d.owner.approve("vol-watch@2");
  await d.owner.go("/strategies/vol-watch");
  await d.owner.own().getByText("$100,000").waitFor({ timeout: 30_000 });
  expect(await d.owner.picked("超过多少提醒").textContent()).toBe("75%");
  // And back, as any version.
  await d.owner.go("/versions/vol-watch@1");
  await d.owner.done(/回退到/, "回退");
  await d.owner.go("/strategies/vol-watch");
  await d.owner.sees("取自到期日", 30);
});
