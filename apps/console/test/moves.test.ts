// Going from page to page: where the history ends up, and what is drawn of the move. The history is
// the router's own, in memory. Its router does nothing without a document, so one stands in that only
// writes to that history what it is asked for.
import { createMemoryHistory, type AnyRouter, type ParsedLocation } from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Heard = (e: never) => void;
/** What the page listens for of its window, and what it asks of it. */
const window = {
  calm: false,
  heard: new Map<string, Heard>(),
  scrollTo: vi.fn<(to: { top: number; behavior: string }) => void>(),
};
beforeEach(() => {
  window.calm = false;
  window.heard.clear();
  window.scrollTo.mockClear();
  vi.resetModules();
  vi.stubGlobal("matchMedia", () => ({ matches: window.calm }));
  vi.stubGlobal("addEventListener", (name: string, hear: Heard) => window.heard.set(name, hear));
  vi.stubGlobal("scrollTo", window.scrollTo);
});
afterEach(() => vi.unstubAllGlobals());

/** The console opened at `first`, its moves followed. */
async function opened(first: string) {
  const m = await import("@/moves");
  const history = createMemoryHistory({ initialEntries: [first] });
  const rendered = new Set<() => void>();
  const go = async (o: { to?: string; href?: string; replace?: boolean }): Promise<void> => {
    const path = (o.href ?? o.to)!;
    if (o.replace) history.replace(path);
    else history.push(path);
  };
  const router = {
    history,
    navigate: go,
    subscribe: (_: "onRendered", draw: () => void) => rendered.add(draw),
  } as unknown as AnyRouter;
  const moved = vi.fn<() => void>();
  m.followMoves(router, moved);
  return {
    ...m,
    ...{ router, history, moved, go },
    /** The page asked for is drawn. */
    arrive: () => rendered.forEach((draw) => draw()),
    at: () => history.location.href,
    index: () => (history.location.state as { __TSR_index: number }).__TSR_index,
  };
}

describe("where a page keeps its scroll", () => {
  const visit = (pathname: string, href: string, key?: string) =>
    ({ pathname, href, state: { __TSR_key: key } }) as ParsedLocation;
  it("a place of the bar is the same page on every visit", async () => {
    const { scrollKey } = await opened("/");
    expect(scrollKey(visit("/orders", "/orders", "a1"))).toBe(
      scrollKey(visit("/orders", "/orders", "b2")),
    );
  });
  it("a place with another list open is another page", async () => {
    const { scrollKey } = await opened("/");
    expect(scrollKey(visit("/orders", "/orders?tab=done", "a1"))).not.toBe(
      scrollKey(visit("/orders", "/orders", "a1")),
    );
  });
  it("a page under a place is a new one each time it is opened", async () => {
    const { scrollKey } = await opened("/");
    const first = scrollKey(visit("/orders/7", "/orders/7", "a1"));
    expect(scrollKey(visit("/orders/7", "/orders/7", "b2"))).not.toBe(first);
    expect(scrollKey(visit("/orders/7", "/orders/7", "a1"))).toBe(first);
  });
});

describe("how a move is drawn", () => {
  it("a page opened under this one comes in as going forward", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/orders/7" });
    expect(c.drawnAs()).toEqual(["forward"]);
    expect(c.moved).toHaveBeenCalledTimes(1);
  });
  it("going back to the page before is drawn as going back", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/orders/7" });
    c.arrive();
    c.history.back();
    expect(c.drawnAs()).toEqual(["back"]);
  });
  it("going forward again in the browser is drawn as going forward", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/orders/7" });
    c.history.back();
    c.history.forward();
    expect(c.drawnAs()).toEqual(["forward"]);
  });
  it("another place of the bar takes its place at once: nothing is drawn", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/settings" });
    expect(c.moves.state).toBe("switching");
    expect(c.drawnAs()).toBe(false);
  });
  it("back from one place of the bar to another draws nothing either", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/settings" });
    c.arrive();
    c.history.back();
    expect(c.drawnAs()).toBe(false);
  });
  it("nothing is drawn once the page has arrived", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/orders/7" });
    c.arrive();
    expect(c.moves.state).toBe("still");
    expect(c.drawnAs()).toBe(false);
  });
  it("nothing is drawn for who asked their phone for less motion", async () => {
    const c = await opened("/orders");
    window.calm = true;
    await c.go({ to: "/orders/7" });
    expect(c.drawnAs()).toBe(false);
  });
  it("a swipe from the edge that the phone drew itself is not drawn a second time", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/orders/7" });
    c.arrive();
    window.heard.get("popstate")!({ hasUAVisualTransition: true } as never);
    c.history.back();
    expect(c.drawnAs()).toBe(false);
    // Only that one move: the next is drawn again.
    c.arrive();
    await c.go({ to: "/orders/7" });
    expect(c.drawnAs()).toEqual(["forward"]);
  });
  it("a sheet or a list changed on the same page is no move", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/orders?tab=done", replace: true });
    expect(c.moves.state).toBe("still");
    expect(c.moved).not.toHaveBeenCalled();
  });
  it("a move dropped for the next one is no fault, and any other failure still is", async () => {
    await opened("/orders");
    const hear = window.heard.get("unhandledrejection")!;
    const dropped = { reason: new DOMException("Transition was skipped", "AbortError") };
    const quiet = { ...dropped, preventDefault: vi.fn<() => void>() };
    hear(quiet as never);
    expect(quiet.preventDefault).toHaveBeenCalledTimes(1);
    for (const reason of [
      new Error("Transition was skipped"),
      new DOMException("x", "AbortError"),
    ]) {
      const loud = { reason, preventDefault: vi.fn<() => void>() };
      hear(loud as never);
      expect(loud.preventDefault).not.toHaveBeenCalled();
    }
  });
});

describe("the back button of a page", () => {
  it("goes to the page one came from", async () => {
    const c = await opened("/notices");
    await c.go({ to: "/orders/7" });
    c.goBack(c.router, "/orders");
    expect(c.at()).toBe("/notices");
  });
  it("goes to the page above where there is none before, as after a message", async () => {
    const c = await opened("/orders/7");
    c.goBack(c.router, "/orders");
    expect(c.at()).toBe("/orders");
    // In its place: back from there does not lead to the order again.
    expect(c.history.canGoBack()).toBe(false);
  });
});

describe("a press on the bar", () => {
  it("on another place opens it", async () => {
    const c = await opened("/");
    c.goTo(c.router, "/", "/orders");
    expect(c.at()).toBe("/orders");
  });
  it("on another place opens it as it was left, such as with the list of what is done", async () => {
    const c = await opened("/orders");
    await c.go({ to: "/orders?tab=done", replace: true });
    c.goTo(c.router, "/orders", "/settings");
    c.goTo(c.router, "/settings", "/orders");
    expect(c.at()).toBe("/orders?tab=done");
  });
  it("on the place that is open scrolls it to the top and goes nowhere", async () => {
    const c = await opened("/orders");
    c.goTo(c.router, "/orders", "/orders");
    expect(window.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "smooth" });
    expect(c.at()).toBe("/orders");
    expect(c.history.length).toBe(1);
  });
  it("on the place that is open jumps to the top for who asked for less motion", async () => {
    const c = await opened("/orders");
    window.calm = true;
    c.goTo(c.router, "/orders", "/orders");
    expect(window.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "auto" });
  });
  it("on the place a page is under goes back to that place, however deep", async () => {
    const c = await opened("/");
    c.goTo(c.router, "/", "/settings");
    await c.go({ to: "/keys" });
    await c.go({ to: "/keys/add" });
    c.goTo(c.router, "/settings", "/settings");
    expect(c.at()).toBe("/settings");
    // Back in the history, not one more page on it.
    expect(c.index()).toBe(1);
  });
  it("on the place a page is under opens the place where the page was come to from elsewhere", async () => {
    const c = await opened("/notices");
    await c.go({ to: "/orders/7" });
    c.goTo(c.router, "/orders", "/orders");
    expect(c.at()).toBe("/orders");
    // In the order's place: back from there leads to the notices it was opened from.
    c.history.back();
    expect(c.at()).toBe("/notices");
  });
  it("on the place a page is under opens the place where the app was opened at that page", async () => {
    const c = await opened("/orders/7");
    c.goTo(c.router, "/orders", "/orders");
    expect(c.at()).toBe("/orders");
    expect(c.history.canGoBack()).toBe(false);
  });
});
