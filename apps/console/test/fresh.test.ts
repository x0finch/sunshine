// An app on the home screen stays open for days: it finds out that a newer build is there, and
// loads it with the next page or when a page of the old one is gone.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const shell = (build: string) =>
  `<html><head><script type="module" src="/assets/index-${build}.js"></script></head></html>`;
const MINUTE = 60_000;

/** The browser as the app sees it: the page it was loaded with, and what the server has now. */
const browser = {
  hidden: false,
  served: shell("Ab3_x-9Z") as string | null,
  heard: new Map<string, () => void>(),
  kept: new Map<string, string>(),
  reload: vi.fn<() => void>(),
  asked: vi.fn<(path: string, how: { cache: string }) => void>(),
};
/** Until everything that was under way has come to its end. */
const settled = () => new Promise<void>((done) => setImmediate(done));

async function loaded(build = "Ab3_x-9Z") {
  const { followVersion, version } = await import("@/parts/fresh");
  const hear = (name: string, tell: () => void) => browser.heard.set(name, tell);
  vi.stubGlobal("document", {
    documentElement: { outerHTML: shell(build) },
    addEventListener: hear,
    get hidden() {
      return browser.hidden;
    },
  });
  vi.stubGlobal("addEventListener", hear);
  vi.stubGlobal("sessionStorage", {
    getItem: (name: string) => browser.kept.get(name) ?? null,
    setItem: (name: string, value: string) => browser.kept.set(name, value),
  });
  vi.stubGlobal("location", { reload: browser.reload });
  vi.stubGlobal("fetch", async (path: string, how: { cache: string }) => {
    browser.asked(path, how);
    if (browser.served === null) throw new TypeError("offline");
    return new Response(browser.served);
  });
  followVersion();
  /** The app comes to the front, or goes to the back. */
  const shown = async (hidden = false) => {
    browser.hidden = hidden;
    browser.heard.get("visibilitychange")!();
    await settled();
  };
  const pageGone = () => browser.heard.get("vite:preloadError")!();
  return { version, shown, pageGone };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-30T08:00:00.000Z"));
  Object.assign(browser, { hidden: false, served: shell("Ab3_x-9Z") });
  browser.heard.clear();
  browser.kept.clear();
  browser.reload.mockClear();
  browser.asked.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the file a build starts with", () => {
  it("is read out of the page, whatever its build is called", async () => {
    const { entry } = await import("@/parts/fresh");
    expect(entry(shell("Ab3_x-9Z"))).toBe("/assets/index-Ab3_x-9Z.js");
    expect(entry(shell("C7"))).toBe("/assets/index-C7.js");
  });
  it("is none in a page that is not the console's", async () => {
    const { entry } = await import("@/parts/fresh");
    expect(entry("<html><body>502 Bad Gateway</body></html>")).toBeUndefined();
    expect(entry("")).toBeUndefined();
  });
});

describe("a newer build", () => {
  it("is found when the app comes to the front, and not loaded under who is reading", async () => {
    const app = await loaded();
    browser.served = shell("Qq81-new");
    await app.shown();
    expect(app.version.state).toBe("found");
    expect(browser.reload).not.toHaveBeenCalled();
  });
  it("is asked for past every cache", async () => {
    const app = await loaded();
    await app.shown();
    expect(browser.asked).toHaveBeenCalledExactlyOnceWith("/", { cache: "no-store" });
  });
  it("is not found while the server still has this build", async () => {
    const app = await loaded();
    await app.shown();
    expect(app.version.state).toBe("current");
  });
  it("is not looked for when the app goes to the back", async () => {
    const app = await loaded();
    browser.served = shell("Qq81-new");
    await app.shown(true);
    expect(browser.asked).not.toHaveBeenCalled();
    expect(app.version.state).toBe("current");
  });
  it("is not taken from a server that cannot be reached or answers something else", async () => {
    const app = await loaded();
    browser.served = null;
    await app.shown();
    browser.served = "<html><body>502 Bad Gateway</body></html>";
    await app.shown();
    expect(app.version.state).toBe("current");
  });
  it("is loaded with the next page, once", async () => {
    const app = await loaded();
    browser.served = shell("Qq81-new");
    await app.shown();
    app.version.send("MOVED");
    app.version.send("MOVED");
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });
});

describe("a page of the old build that is gone", () => {
  it("has the app load anew", async () => {
    const app = await loaded();
    app.pageGone();
    expect(browser.reload).toHaveBeenCalledTimes(1);
  });
  it("does not have it load again within a minute of the last time: no loop", async () => {
    const first = await loaded();
    first.pageGone();
    // The page that came of it, half a minute on, finds one gone too.
    vi.resetModules();
    vi.setSystemTime(Date.now() + MINUTE / 2);
    const second = await loaded();
    second.pageGone();
    expect(browser.reload).toHaveBeenCalledTimes(1);
    expect(second.version.state).toBe("current");
  });
  it("has it load again when the last time is more than a minute ago", async () => {
    const first = await loaded();
    first.pageGone();
    vi.resetModules();
    vi.setSystemTime(Date.now() + MINUTE + 1);
    const second = await loaded();
    second.pageGone();
    expect(browser.reload).toHaveBeenCalledTimes(2);
  });
});
