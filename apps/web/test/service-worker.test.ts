// The service worker that shows a page shell while the server wakes (public/sw.js), run the
// way a browser runs it: its script in a worker scope, then the events the browser sends it.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

const SCRIPT = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://console.test";

interface Worker {
  /** A request as the browser hands it over; what the worker answered, or undefined. */
  fetch: (path: string, mode?: RequestMode) => Promise<Response> | undefined;
  activate: () => Promise<void>;
  network: {
    requests: string[];
    answer: (path: string, response: Response) => void;
    fail: (path: string) => void;
  };
  deleted: string[];
  claimed: () => boolean;
}

function worker(): Worker {
  const listeners = new Map<string, (event: unknown) => void>();
  const pending = new Map<string, { resolve: (r: Response) => void; reject: (e: Error) => void }>();
  const requests: string[] = [];
  const deleted: string[] = [];
  let claimed = false;
  const scope = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    skipWaiting: () => Promise.resolve(),
    clients: { claim: async () => void (claimed = true) },
    caches: {
      keys: async () => ["left-over"],
      delete: async (key: string) => void deleted.push(key),
    },
    // The network: a request waits until the test answers it.
    fetch: (request: Request | string) => {
      const url = new URL(typeof request === "string" ? request : request.url);
      requests.push(url.pathname + url.search);
      return new Promise<Response>((resolve, reject) =>
        pending.set(url.pathname + url.search, { resolve, reject }),
      );
    },
    setTimeout,
    Response,
    URL,
    Promise,
  };
  vm.runInNewContext(SCRIPT, { ...scope, self: scope });
  return {
    fetch(path, mode = "navigate") {
      let answer: Promise<Response> | undefined;
      const request = { url: `${ORIGIN}${path}`, method: "GET", mode };
      listeners.get("fetch")?.({ request, respondWith: (r: Promise<Response>) => (answer = r) });
      return answer;
    },
    async activate() {
      let done: Promise<void> = Promise.resolve();
      listeners.get("activate")?.({ waitUntil: (p: Promise<void>) => (done = p) });
      await done;
    },
    network: {
      requests,
      answer: (path, response) => pending.get(path)?.resolve(response),
      fail: (path) => pending.get(path)?.reject(new TypeError("Failed to fetch")),
    },
    deleted,
    claimed: () => claimed,
  };
}

const page = (text: string) => new Response(text, { headers: { "content-type": "text/html" } });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a page opened while the server wakes", () => {
  test("is the server's own page when the server answers in time", async () => {
    const sw = worker();
    const answer = sw.fetch("/strategies");
    await vi.advanceTimersByTimeAsync(500);
    sw.network.answer("/strategies", page("strategies"));
    expect(await (await answer!).text()).toBe("strategies");
  });

  test("is the waking shell when the server is late, then the real page once it is up", async () => {
    const sw = worker();
    const answer = sw.fetch("/strategies");
    await vi.advanceTimersByTimeAsync(1500);
    const shell = await answer!;
    expect(shell.headers.get("cache-control")).toBe("no-store");
    const html = await shell.text();
    expect(html).toContain("正在唤醒服务器");
    expect(html).toContain("location.reload()");

    // The shell asks until the server answers; the reload that follows is not answered with
    // the shell again, however slow the page itself is.
    const probe = sw.fetch("/sw.js?wake", "cors");
    sw.network.answer("/sw.js?wake", new Response("", { status: 200 }));
    expect((await probe!).status).toBe(200);
    const again = sw.fetch("/strategies");
    await vi.advanceTimersByTimeAsync(5000);
    sw.network.answer("/strategies", page("strategies, slowly"));
    expect(await (await again!).text()).toBe("strategies, slowly");
  });

  test("is the waking shell when the network fails before the server answers", async () => {
    const sw = worker();
    const answer = sw.fetch("/");
    sw.network.fail("/");
    await vi.advanceTimersByTimeAsync(1500);
    expect(await (await answer!).text()).toContain("正在唤醒服务器");
  });
});

describe("what the worker leaves alone", () => {
  test("sign-in, the MCP endpoint, server functions and assets go to the network untouched", () => {
    const sw = worker();
    expect(sw.fetch("/api/auth/passkey/generate-authenticate-options")).toBeUndefined();
    expect(sw.fetch("/api/mcp")).toBeUndefined();
    expect(sw.fetch("/api/auth/get-session", "cors")).toBeUndefined();
    expect(sw.fetch("/_serverFn/abc", "cors")).toBeUndefined();
    expect(sw.fetch("/assets/index-abc.js", "no-cors")).toBeUndefined();
    expect(sw.network.requests).toEqual([]);
  });

  test("it keeps nothing: what any earlier script cached is removed when a new one takes over", async () => {
    const sw = worker();
    await sw.activate();
    expect(sw.deleted).toEqual(["left-over"]);
    expect(sw.claimed()).toBe(true);
  });
});
