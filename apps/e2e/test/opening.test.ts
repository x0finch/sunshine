import { expect, it } from "vite-plus/test";
import { eager, pages } from "../src/drill.ts";
import { PHONE } from "../src/people.ts";
import { CONSOLE } from "../src/stack.ts";

const d = pages("fresh");
const title = (name: string) => d.owner.page.getByRole("heading", { name, level: 1 });

it("opened by its icon the app leads to the approvals only when something waits", async () => {
  const app = await d.another();
  const { page } = app;
  await app.onHomeScreen();
  // What was drawn on the way, however briefly.
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    new MutationObserver(() => {
      const now = document.querySelector("h1")?.textContent;
      if (now && now !== seen.at(-1)) seen.push(now);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const seen = () => page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  await app.go("/orders");
  await app.sees("还没有策略");
  expect(new URL(page.url()).pathname).toBe("/");
  expect(await seen()).not.toContain("审批");
  await d.agent.submit(eager(), "波动率低时买看涨期权");
  await app.go("/orders");
  await app.sees("波动率低时买看涨期权");
  expect(new URL(page.url()).pathname).toBe("/orders");
  // Any other address is what somebody asked for.
  await app.go("/notices");
  await page.getByRole("heading", { name: "通知", level: 1 }).waitFor();
});

it("the icon has the number of what waits", async () => {
  await d.owner.page.addInitScript(() => {
    navigator.setAppBadge = async (n) => void (document.documentElement.dataset.badge = String(n));
  });
  await d.owner.go("/settings");
  const badge = () => d.owner.page.evaluate(() => document.documentElement.dataset.badge);
  await expect.poll(badge).toBe("1");
});

it("the bar and rows are drawn before the app is there, and no door has them", async () => {
  const { page } = d.owner;
  let come!: () => void;
  const held = new Promise<void>((done) => (come = done));
  await page.route("**/*.js", async (route) => {
    await held;
    await route.continue();
  });
  const rows = page.getByRole("status", { name: "正在读取" });
  await page.goto(`${CONSOLE}/login`, { waitUntil: "commit" });
  await page.locator(".opening").waitFor({ state: "attached" });
  expect(await rows.isVisible()).toBe(false);
  await page.goto(`${CONSOLE}/notices`, { waitUntil: "commit" });
  await rows.waitFor();
  await d.owner.sees("总览");
  await d.shot(d.owner, "phone-opening");
  come();
  await title("通知").waitFor();
  await page.unroute("**/*.js");
});

it("a server that does not answer is said, and asked again", async () => {
  const { page } = d.owner;
  await page.route("**/api/**", (route) => route.abort());
  await d.owner.go("/settings");
  await d.owner.sees("连不上服务");
  await page.unroute("**/api/**");
  await d.owner.press("重试");
  await title("设置").waitFor();
});

it("without a network the app says so in its own look, and comes back by itself", async () => {
  const away = await d.another({ ...PHONE, serviceWorkers: "allow" });
  const { page } = away;
  await away.go("/settings");
  await away.pick("外观", "浅色");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.context().setOffline(true);
  await away.go("/notices");
  await away.sees("连不上服务");
  // It is the app still: its bar stands there, and pressing again says that it tries.
  await page.getByRole("navigation", { name: "主导航" }).waitFor();
  await d.shot(away, "phone-no-network-light");
  await page.evaluate(() => localStorage.setItem("look", "dark"));
  await away.place("通知");
  await away.sees("连不上服务");
  await d.shot(away, "phone-no-network-dark");
  await page.evaluate(() => localStorage.setItem("look", "light"));
  await away.go("/notices");
  await away.press("重试");
  await away.sees("连不上服务");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(255, 255, 255)",
  );
  await page.context().setOffline(false);
  await page.getByRole("heading", { name: "通知", level: 1 }).waitFor();
  // What the app itself asks for is never answered by what was kept.
  expect(
    await page.evaluate(async () =>
      (await caches.open("offline")).keys().then((k) => k.map((r) => new URL(r.url).pathname)),
    ),
  ).toEqual(["/offline", "/offline.js"]);
});

it("every size of iPhone has its image to start with, in the look that was chosen", async () => {
  await d.owner.go("/settings");
  await d.owner.pick("外观", "浅色");
  const images = await d.owner.page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll<HTMLLinkElement>("[rel=apple-touch-startup-image]")].map(
        async (l) => {
          const image = new Image();
          image.src = l.href;
          await image.decode();
          const [w, h, dpr] = [...l.media.matchAll(/: (\d+)/g)].map((m) => Number(m[1]));
          return {
            fits: image.width === w! * dpr! && image.height === h! * dpr!,
            light: l.href.endsWith("-light.png"),
          };
        },
      ),
    ),
  );
  expect(images.length).toBeGreaterThan(20);
  expect(images.filter((i) => !i.fits || !i.light)).toEqual([]);
  await d.owner.pick("外观", "深色");
});
