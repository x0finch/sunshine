export const watcher = (): Record<string, string> => ({
  "strategy.py": "class Strategy:\n    def tick(self, ctx):\n        ctx.report(iv=52.4)\n",
  "manifest.json": JSON.stringify({
    type: "strategy",
    id: "vol-watch",
    name: "期权波动率监控",
    kind: "monitor",
    trades: false,
    venue: "okx",
    every: 60,
    params: { alert_iv: { label: "超过多少提醒", unit: "%", default: 65, options: [55, 65, 75] } },
    commands: { check: { label: "马上检查", text: "现在就查一次。" } },
    metrics: { iv: { label: "平值波动率", unit: "%" } },
    states: {
      initial: "normal",
      labels: { normal: "正常", high: "偏高" },
      transitions: [
        { from: ["normal"], on: "rose", to: "high" },
        { from: ["high"], on: "fell", to: "normal" },
      ],
    },
    carries: { normal: "normal", high: "high" },
  }),
  "ui.json": JSON.stringify({
    root: "page",
    elements: {
      page: { type: "Stack", children: ["now", "chart", "settings"] },
      now: { type: "Section", props: { title: "现在" }, children: ["iv"] },
      iv: { type: "Metric", props: { label: "BTC 平值波动率", value: { $state: "/report/iv" } } },
      chart: { type: "Section", props: { title: "30 天" }, children: ["line"] },
      line: { type: "LineChart", props: { metric: "iv" } },
      settings: { type: "Section", props: { title: "参数" }, children: ["limit", "go"] },
      limit: { type: "Setting", props: { param: "alert_iv" } },
      go: { type: "Button", props: { command: "check" } },
    },
  }),
});
