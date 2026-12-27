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
