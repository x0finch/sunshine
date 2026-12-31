// The shell a strategy's own page runs in, in a frame of the console. It is all the page can reach:
// the headers (scripts/build.ts) leave it no network, no storage, no window and no passkey, and what
// they do not cover is taken away here before a word of the page runs.
import * as echarts from "echarts";
import { STRIP } from "./strip.ts";
import type { FromShell, ToShell } from "./words.ts";

type State = Record<string, unknown>;
type Points = { at: string; value: unknown }[];
const say = (it: FromShell): void => parent.postMessage(it, "*");

// No header stops WebRTC in every browser, and it reaches any address.
for (const name of Object.getOwnPropertyNames(self))
  if (/rtc/i.test(name)) Reflect.deleteProperty(self, name);
const left = "RTCPeerConnection" in self || "webkitRTCPeerConnection" in self;

let state: State | null = null;
let look: ToShell["look"];
const listeners: ((state: State) => void)[] = [];
const waiting = new Map<number, (points: Points) => void>();
let asked = 0;

const tell = (): void => {
  if (state !== null) for (const fn of listeners) fn(structuredClone(state));
};
Object.defineProperty(self, "sunshine", {
  value: Object.freeze({
    onState(fn: (state: State) => void): void {
      listeners.push(fn);
      if (state !== null) fn(structuredClone(state));
    },
    history: (field: string, days = 30): Promise<Points> =>
      new Promise((done) => {
        waiting.set(++asked, done);
        say({ says: "history", ask: asked, field, days });
      }),
    dispatch: (name: string, input: Record<string, string | number> = {}): void =>
      say({ says: "dispatch", name, input }),
  }),
});

/** What a chart looks like when the page says nothing about it. */
const chartTheme = () => {
  const of = (name: string) => look?.colours[name];
  const axis = {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: of("dim") },
    splitLine: { lineStyle: { color: of("border") } },
  };
  return {
    color: ["info", "coin-2", "coin-3", "gain", "loss", "warning"].map(of),
    backgroundColor: "transparent",
    textStyle: { color: of("foreground"), fontFamily: "inherit" },
    ...{ categoryAxis: axis, valueAxis: axis, timeAxis: axis, logAxis: axis },
    tooltip: {
      backgroundColor: of("popover"),
      borderColor: of("border"),
      textStyle: { color: of("popover-foreground"), fontSize: 12 },
    },
  };
};
const charts = new Set<echarts.ECharts>();
Object.defineProperty(self, "echarts", {
  value: {
    ...echarts,
    init(...[dom, theme, how]: Parameters<typeof echarts.init>): echarts.ECharts {
      const chart = echarts.init(dom, theme ?? chartTheme(), how);
      charts.add(chart);
      return chart;
    },
  },
});

function paint(root: HTMLElement): void {
  if (look === undefined) return;
  for (const [name, colour] of Object.entries(look.colours))
    root.style.setProperty(`--${name}`, colour);
  root.style.colorScheme = look.dark ? "dark" : "light";
}
function draw(): void {
  paint(document.documentElement);
  for (const chart of charts)
    if (chart.isDisposed()) charts.delete(chart);
    else chart.setTheme(chartTheme());
}

function hear(e: MessageEvent<ToShell>): void {
  if (e.source !== parent) return;
  const { look: seen, state: now, points, ping } = e.data;
  if (seen) {
    look = seen;
    draw();
  }
  if (now) state = now;
  if (seen || now) tell();
  if (points) {
    waiting.get(points.ask)?.(points.points);
    waiting.delete(points.ask);
  }
  if (ping !== undefined) say({ says: "pong", ping });
}

const RUNS = /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script)$/i;
/** The page with every script known by its hash, so that no other ever runs: a frame made with
 * `srcdoc` or `javascript:` would have its WebRTC back. What runs there too takes it away first. */
async function sealed(html: string): Promise<string> {
  const page = new DOMParser().parseFromString(html, "text/html");
  const hashes: string[] = [];
  for (const s of page.querySelectorAll("script")) {
    if (!RUNS.test(s.type.trim())) continue;
    s.textContent = STRIP + s.textContent;
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s.textContent));
    hashes.push(`'sha256-${btoa(String.fromCharCode(...new Uint8Array(hash)))}'`);
  }
  const only = page.createElement("meta");
  only.httpEquiv = "Content-Security-Policy";
  only.content = `script-src ${hashes.join(" ") || "'none'"}`;
  const wide = page.createElement("meta");
  wide.name = "viewport";
  wide.content = "width=device-width, initial-scale=1";
  // Under what the page says itself, which wins.
  const style = page.createElement("style");
  style.textContent = STYLE;
  page.head.prepend(only, wide, style);
  // Before its scripts run, which may read a colour.
  paint(page.documentElement);
  return `<!doctype html>${page.documentElement.outerHTML}`;
}

const STYLE = document.querySelector("style")!.textContent;
async function first(e: MessageEvent<ToShell>): Promise<void> {
  if (e.source !== parent || e.data.page === undefined) return;
  removeEventListener("message", first);
  look = e.data.look;
  state = e.data.state ?? null;
  const whole = await sealed(e.data.page);
  document.open();
  // Opening it anew forgets every listener there was.
  addEventListener("message", hear);
  document.write(whole);
  document.close();
  const tall = (): void => say({ says: "height", height: document.body.offsetHeight });
  new ResizeObserver(tall).observe(document.body);
}
if (left) say({ says: "refused" });
else {
  addEventListener("message", first);
  say({ says: "ready" });
}
