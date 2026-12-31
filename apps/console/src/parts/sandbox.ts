// The console's end of a strategy's own page: a frame on another domain (apps/page), and messages. It
// is given what it may show and asks for what it wants; it is never believed.
import { drawnLook } from "@sunshine/kit/look";
import theme from "@sunshine/kit/theme.css?raw";
import { heard, type FromShell, type ToShell } from "@sunshine/page/words";
import { Running } from "@/machine";
import { isAlone, whenAlone } from "@sunshine/signing/alone";

const AT: string = import.meta.env.VITE_PAGE_ORIGIN ?? "";
/** Seconds without an answer after which nobody waits longer. */
const PATIENCE = 8;
/** The colours a page may name: the theme's own words for them, not what else stands in its file. */
const NAMES = [
  ...new Set([...theme.matchAll(/--([a-z\d-]+): (?:#|var\(--info\))/g)].map((m) => m[1]!)),
].filter((n) => !/^(?:color|code)-/.test(n));

const looks = (): NonNullable<ToShell["look"]> => {
  const drawn = getComputedStyle(document.documentElement);
  return {
    dark: drawnLook() === "dark",
    colours: Object.fromEntries(NAMES.map((n) => [n, drawn.getPropertyValue(`--${n}`).trim()])),
  };
};

export interface Hosted {
  /** Under which name it is remembered that this page hung; null where nobody is to know. */
  id: string | null;
  page: string;
  state: Record<string, unknown>;
  height: (px: number) => void;
  history: (field: string, days: number) => Promise<{ at: string; value: unknown }[]>;
  dispatch: (name: string, input: Record<string, string | number>) => void;
}
export class Sandbox {
  readonly view: Running;
  private readonly box: HTMLElement;
  private readonly of: Hosted;
  private state: Record<string, unknown>;
  private frame: HTMLIFrameElement | null = null;
  private clock = 0;
  /** Seconds since it was last heard. They only pass while the console is seen and runs itself: a
   * phone that slept, or a console held up, is not the page's silence. */
  private quiet = 0;
  private readonly stops: (() => void)[] = [];

  constructor(box: HTMLElement, of: Hosted, view = new Running("strategyView")) {
    this.box = box;
    this.of = of;
    this.state = of.state;
    this.view = view;
    view.does({
      load: () => this.load(),
      handOver: () => {
        // Kept until it answers: a page that hangs may take the console with it, and then this is all
        // that is left to tell the next visit.
        this.remember(true);
        this.say({ page: of.page, state: this.state, look: looks(), ping: 0 });
      },
      remove: () => this.remove(),
    });
    const hear = (e: MessageEvent) => {
      if (this.frame === null || e.source !== this.frame.contentWindow) return;
      const it = heard(e.data);
      if (it !== null) this.heard(it);
    };
    addEventListener("message", hear);
    // Reloaded or left between a question and its answer. A console that is held up never comes here.
    const gone = () => this.unsaid();
    addEventListener("pagehide", gone);
    this.stops.push(
      () => removeEventListener("pagehide", gone),
      () => removeEventListener("message", hear),
      whenAlone(() => this.view.send("KEY")),
    );
    view.send("SHOW", { keyOpen: isAlone(), hungBefore: this.hung() });
  }
  shows(state: Record<string, unknown>): void {
    this.state = state;
    if (this.view.state === "running") this.say({ state });
  }
  redraw(): void {
    if (this.view.state === "running") this.say({ look: looks() });
  }
  leave(): void {
    this.unsaid();
    this.view.send("LEAVE");
    for (const stop of this.stops) stop();
  }

  private unsaid(): void {
    if (this.view.state === "running" || this.view.state === "starting") this.remember(false);
  }
  private load(): void {
    this.quiet = 0;
    this.remember(false);
    const frame = document.createElement("iframe");
    frame.title = "策略自己的页面";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.className = "block w-full border-0";
    frame.src = `${AT}/`;
    this.frame = frame;
    this.box.replaceChildren(frame);
    this.clock = window.setInterval(() => this.tick(), 1000);
  }
  private remove(): void {
    clearInterval(this.clock);
    this.frame = null;
    this.box.replaceChildren();
  }
  private tick(): void {
    if (document.visibilityState !== "visible") return;
    if (++this.quiet > PATIENCE || !AT) return this.view.send("SILENT");
    if (this.view.state !== "opening" && this.quiet % 2 === 1) {
      this.remember(true);
      this.say({ ping: this.quiet });
    }
  }
  private heard(it: FromShell): void {
    if (it.says === "refused") return this.view.send("SILENT");
    if (it.says === "ready") {
      this.quiet = 0;
      return this.view.send("READY");
    }
    if (it.says === "pong") {
      this.quiet = 0;
      this.remember(false);
      if (this.view.state === "starting") {
        this.view.send("ANSWERED");
        this.shows(this.state);
      }
    } else if (it.says === "height") this.of.height(it.height);
    else if (it.says === "dispatch") this.of.dispatch(it.name, it.input);
    else
      void this.of
        .history(it.field, it.days)
        .catch(() => [])
        .then((points) => this.say({ points: { ask: it.ask, points } }));
  }
  private say(it: ToShell): void {
    // Its origin is opaque, so no address can be named; the frame shows nothing but the shell.
    this.frame?.contentWindow?.postMessage(it, "*");
  }
  private readonly key = () => `hung:${this.of.id}`;
  private hung(): boolean {
    try {
      return this.of.id !== null && localStorage.getItem(this.key()) !== null;
    } catch {
      return false;
    }
  }
  private remember(hung: boolean): void {
    if (this.of.id === null) return;
    try {
      if (hung) localStorage.setItem(this.key(), "1");
      else localStorage.removeItem(this.key());
    } catch {
      // A private window keeps nothing: the page is then simply tried again.
    }
  }
}
