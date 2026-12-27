/** One of the older form. */
export const watcher = (): Record<string, string> => ({
  "strategy.ts":
    "export class Strategy {\n  tick(ctx: any): void {\n    ctx.report({ iv: 52.4 });\n  }\n}\n",
  "manifest.json": JSON.stringify({
    type: "strategy",
    id: "vol-watch",
    name: "期权波动率监控",
    kind: "monitor",
    keys: [],
    venue: "okx",
    every: 60,
    params: { alert_iv: { label: "超过多少提醒", unit: "%", default: 65, options: [55, 65, 75] } },
    commands: { check: { label: "马上检查" } },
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
      line: { type: "LineChart", props: { metric: "iv", unit: "%" } },
      settings: { type: "Section", props: { title: "参数" }, children: ["limit", "go"] },
      limit: { type: "Setting", props: { param: "alert_iv" } },
      go: { type: "Button", props: { command: "check" } },
    },
  }),
});

/** One that only watches, as an agent submits it. */
export const looker = (): Record<string, string> => ({
  "strategy.ts":
    "export const initial = { iv: 0 };\nexport const reducer = (s: any) => void s.iv++;\n",
  "manifest.json": JSON.stringify({
    id: "vol-watch",
    name: "期权波动率监控",
    permissions: { okx: { access: ["market"], why: "看波动率" } },
    state: {
      alert_iv: { label: "提醒线", unit: "%", default: 65, options: [55, 65, 75], edit: "owner" },
      iv: { label: "平值波动率", unit: "%", history: true, overview: true },
    },
    actions: { look: { every: "1m", label: "马上检查" } },
  }),
  "page.html":
    "<h2>波动率</h2><p id=iv></p><script>sunshine.onState((s) => (document.getElementById('iv').textContent = s.iv));</script>",
});
