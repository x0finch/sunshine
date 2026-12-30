// Who uses it: the owner with a browser and a passkey, a viewer, an agent over MCP.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  chromium,
  type Browser,
  type BrowserContextOptions,
  type CDPSession,
  type Page,
} from "playwright";
import { CONSOLE, KEYS, type Stack } from "./stack.ts";

export const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
};
export const DESK: BrowserContextOptions = { viewport: { width: 1440, height: 900 } };

export const launch = (s: Stack): Promise<Browser> =>
  chromium.launch({
    ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
    args: [
      "--no-proxy-server",
      // The glass over a page is drawn with WebGL, which takes seconds a page without a graphics
      // card. It is only wanted in pictures (`SHOTS`); without it the glass is a frosted panel.
      ...(process.env.SHOTS
        ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
        : ["--disable-3d-apis"]),
      "--host-resolver-rules=MAP *.sunshine.test 127.0.0.1, MAP *.strategies.test 127.0.0.1",
      `--ignore-certificate-errors-spki-list=${s.spki}`,
    ],
  });

/** What the slide says that puts a version on. */
const PUT_ON = "滑动批准";
export class Person {
  readonly page: Page;
  /** What the browser complained about; a drill ends with none it did not expect. */
  readonly errors: string[] = [];
  /** What the page told in passing, which is gone again by the time a drill fails. */
  readonly toasts: string[] = [];
  /** Kept for good: when one of its kind is let go, the page loses its passkey. */
  private readonly cdp: CDPSession;
  private constructor(page: Page, cdp: CDPSession) {
    this.page = page;
    this.cdp = cdp;
  }
  static async open(browser: Browser, how: BrowserContextOptions): Promise<Person> {
    // What a drill holds back or answers itself must not go around it through the worker, which
    // is there for one page only (opening.test.ts).
    const page = await (
      await browser.newContext({ serviceWorkers: "block", ...how, locale: "zh-CN" })
    ).newPage();
    const cdp = await page.context().newCDPSession(page);
    const p = new Person(page, cdp);
    page.on("pageerror", (e) => p.errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") p.errors.push(m.text());
      if (m.text().startsWith("toast ")) p.toasts.push(m.text());
    });
    await page.addInitScript(() => {
      const seen = new WeakSet<Element>();
      new MutationObserver(() => {
        for (const it of document.querySelectorAll("[data-slot=toast]"))
          if (!seen.has(it)) {
            seen.add(it);
            console.debug(`toast ${new Date().toISOString()} ${it.textContent}`);
          }
      }).observe(document, { subtree: true, childList: true });
    });
    await cdp.send("WebAuthn.enable");
    const options = {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      hasPrf: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    } as const;
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options });
    return p;
  }
  /** From now on the console is opened by its icon on the home screen. No browser plays that. */
  onHomeScreen = () =>
    this.page.addInitScript(() => {
      const ask = window.matchMedia.bind(window);
      window.matchMedia = (q) => ask(q === "(display-mode: standalone)" ? "all" : q);
    });
  /** Presses a place of the bar. */
  place = (name: string) =>
    this.page.getByRole("navigation", { name: "主导航" }).getByRole("tab", { name }).tap();
  /** Whether the finger is the right one, on the page now open. Played here and not by the virtual
   * authenticator, which locks itself for good after a few wrong ones. */
  finger = (right: boolean) =>
    this.page.evaluate((ok) => {
      if (ok) return void Reflect.deleteProperty(navigator.credentials, "get");
      navigator.credentials.get = () => Promise.reject(new DOMException("", "NotAllowedError"));
    }, right);
  go = (path: string) => this.page.goto(CONSOLE + path);
  press = (name: string | RegExp) =>
    this.page
      .getByRole("button", { name, exact: typeof name === "string" })
      .filter({ visible: true })
      .first()
      .click();
  link = (name: string | RegExp) =>
    this.page.getByRole("link", { name }).filter({ visible: true }).first().click();
  /** Something of a menu: the page's own, unless another is named. */
  async menu(item: string, which: string | RegExp = "更多"): Promise<void> {
    await this.press(which);
    // A strategy's is a sheet, whose every line is a button; the others grow out of their button.
    const line = this.dialog().getByRole("button", { name: item, exact: true });
    await this.page.locator("[role^=menuitem]").filter({ hasText: item }).or(line).click();
    await this.arrived();
  }
  /** A page of a sheet that comes in from the side has come: nothing is measured or pressed on its way. */
  arrived = () =>
    this.page.locator('.sheet-leaf:not([data-move="still"])').waitFor({ state: "detached" });
  /** Puts away the sheet that is open. */
  async away(): Promise<void> {
    await this.page.keyboard.press("Escape");
    await this.gone();
  }
  /** What a strategy shows of its own, in its frame. */
  own = () => this.page.frameLocator("iframe[title=策略自己的页面]");
  /** What shows the value chosen of several, and opens the others. */
  picked = (what: string) => this.page.getByRole("combobox", { name: what });
  /** Another value for something with several. */
  async pick(what: string, value: string): Promise<void> {
    await this.picked(what).click();
    await this.page.getByRole("option", { name: value }).click();
  }
  /** One of the things beside the title of the sheet that a key opens. */
  async ofKey(name: string, what: "重命名" | "删除"): Promise<void> {
    await this.press(new RegExp(`^${name}`));
    await this.dialog().getByRole("button", { name: what, exact: true }).click();
  }
  /** Chooses one of a few, once the page that brings them has come to rest: a finger waits for that
   * too, and the glass over the choice takes a press that is not forced for itself. */
  async tab(name: string): Promise<void> {
    const choice = this.page.getByRole("radio", { name });
    const handle = await choice.elementHandle();
    await handle!.waitForElementState("stable");
    await choice.click({ force: true });
    await choice.and(this.page.locator(":checked, [aria-checked=true]")).waitFor();
  }
  sees = (text: string | RegExp, seconds = 20) =>
    this.page
      .getByText(text)
      .filter({ visible: true })
      .first()
      .waitFor({ timeout: seconds * 1000 });
  status = (text: string | RegExp, seconds = 60) =>
    this.page
      .getByRole("status")
      .filter({ hasText: text })
      .first()
      .waitFor({ timeout: seconds * 1000 });
  /** Something of a menu that asks: answers the dialog with yes and waits until it is done. */
  async chosen(item: string, yes: string): Promise<void> {
    await this.menu(item);
    await this.answer(yes);
  }
  /** Presses a button that asks, and answers the dialog with yes. */
  async confirm(name: string | RegExp, yes: string): Promise<void> {
    await this.press(name);
    await this.page.getByRole("dialog").getByRole("button", { name: yes, exact: true }).click();
  }
  /** The same, and waits until it is done. */
  async done(name: string | RegExp, yes: string): Promise<void> {
    await this.press(name);
    await this.answer(yes);
  }
  private async answer(yes: string): Promise<void> {
    await this.page.getByRole("dialog").getByRole("button", { name: yes, exact: true }).click();
    await this.page.locator("[data-slot=toast][data-type=success]").first().waitFor();
    // Asked in a strategy's sheet, the sheet stays for what is done next: it is put away here.
    const stays = await this.dialog().locator(".sheet-leaf").count();
    if (stays) {
      // Once it is answered: its page gives way to the list it was chosen from.
      await this.dialog()
        .getByRole("button", { name: yes, exact: true })
        .waitFor({ state: "detached" });
      await this.arrived();
      await this.page.keyboard.press("Escape");
    }
    await this.gone();
  }
  async setUp(s: Stack): Promise<void> {
    await this.go("/");
    await this.page.waitForURL("**/setup**");
    await this.page.getByLabel("设置码").fill(s.setupCode);
    await this.press("创建管理员的通行密钥");
    await this.knownToEngine(false);
    await this.page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await this.press("复制值");
    await this.sees("已复制");
    s.ownerKeys = await this.page.evaluate(() => navigator.clipboard.readText());
    await this.press("进入");
    await this.dialog().waitFor({ state: "hidden" });
  }
  /** What the picture over 让引擎认出你 shows. */
  knownToEngine = (yes: boolean) =>
    this.dialog()
      .getByRole("img", { name: yes ? "引擎已经认出你" : "引擎还没有认出你" })
      .waitFor({ timeout: 60_000 });
  async addAgent(name: string): Promise<string> {
    await this.go("/people");
    await this.menu("添加 Agent", "添加");
    await this.page.getByLabel("名字").fill(name);
    await this.dialog().getByRole("button", { name: "添加" }).click();
    await this.sees(`${name} 已添加`);
    const secret = (await this.page.getByRole("dialog").locator("code").nth(1).textContent())!;
    await this.press("我已经存好了");
    return secret;
  }
  async approve(version: string, account?: string): Promise<void> {
    await this.go(`/versions/${version}`);
    // Until its keys are chosen the slide says which one is missing.
    await this.page.getByRole("slider").waitFor();
    if (account) {
      await this.pick("交易密钥", account);
    }
    await this.putOn();
  }
  /** Slides to put on the version that is shown, which leads to the strategy that then runs. */
  async putOn(name: string | RegExp = PUT_ON): Promise<void> {
    await this.slide(1, undefined, name);
    await this.page.waitForURL("**/strategies/*");
  }
  private dialog = () => this.page.getByRole("dialog");
  private gone = () => this.dialog().waitFor({ state: "hidden", timeout: 60_000 });
  /** From the order's page to the question whether to sign it. */
  async toSign(id: string): Promise<void> {
    await this.go(`/orders/${id}`);
    await this.press(/签名下单|再签一次/);
    await this.dialog().getByText("真正签名的内容").waitFor();
  }
  /** Types a key in, as it is or with some of it changed. */
  async fillKey(role: keyof typeof KEYS, name: string, changed: object = {}): Promise<void> {
    await this.go("/keys");
    await this.press("添加密钥");
    if (role === "交易") await this.pick("用途", "交易");
    await this.typeKey(role, name, changed);
  }
  /** The same where the form is open already. */
  async typeKey(role: keyof typeof KEYS, name: string, changed: object = {}): Promise<void> {
    await this.page.getByLabel("名字").fill(name);
    for (const [label, value] of Object.entries({ ...KEYS[role], ...changed }))
      await this.page.getByLabel(label).fill(value as string);
  }
  async addKey(role: keyof typeof KEYS, name: string, changed: object = {}): Promise<void> {
    await this.fillKey(role, name, changed);
    await this.press("加密保存");
    // The first key of an account asks what to call it; saved as it is, it keeps the usual name.
    const asks = this.page.getByText("这个账户叫什么");
    await Promise.any([asks.waitFor({ timeout: 60_000 }), this.gone()]);
    if (await asks.isVisible()) await this.press("保存");
    await this.gone();
    await this.sees(name);
  }
  /** Gives the page a longer past than a drill has: what each strategy had in the last hours, or at
   * the end of the last days. The last figure is always its own. */
  async past(hours: Record<string, number[]>, days: Record<string, number[]> = {}): Promise<void> {
    const back = (n: number, unit: number) => new Date(Date.now() - n * unit).toISOString();
    await this.page.unrouteAll({ behavior: "wait" });
    await this.page.route("**/api/strategies/*/metrics?*", async (route) => {
      const value = hours[new URL(route.request().url()).pathname.split("/")[3]!];
      const at = value?.map((_, i) => back(value.length - 1 - i, 3_600_000));
      await route.fulfill({ json: value ? { funds: { at, value } } : {} });
    });
    await this.page.route("**/api/funds?*", (route) =>
      route.fulfill({
        json: Object.fromEntries(
          Object.entries(days).map(([id, list]) => [
            id,
            list.map((value, i) => ({
              day: back(list.length - 1 - i, 86_400_000).slice(0, 10),
              value,
            })),
          ]),
        ),
      }),
    );
  }
  slider = (name: string | RegExp = "滑动签名并发送") => this.page.getByRole("slider", { name });
  thumb = () => this.page.locator("[data-glass-slide=thumb]");
  /** Slides a finger over what signs, all the way or a share of it, and lets go. `held` is while it
   * is there still. */
  async slide(share = 1, held?: () => Promise<void>, name?: string | RegExp): Promise<void> {
    const thumb = this.thumb();
    // The sheet has come to rest, and it can be signed.
    await this.slider(name).and(this.page.locator(":enabled")).waitFor();
    await thumb.click({ trial: true });
    const at = (await thumb.boundingBox())!;
    const track = (await thumb.locator("..").boundingBox())!;
    const [x, y] = [at.x + at.width / 2, at.y + at.height / 2];
    const way = (track.width - at.width) * share;
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", moved = 0) =>
      this.cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x: x + moved, y: y + moved / 20 }],
      });
    await touch("touchStart");
    for (let i = 1; i <= 10; i++) await touch("touchMove", (way * i) / 10);
    await held?.();
    await touch("touchEnd");
  }
  async sign(id: string): Promise<void> {
    await this.toSign(id);
    await this.slide();
    await this.gone();
  }
}

export class Agent {
  private readonly credential: string;
  constructor(credential: string) {
    this.credential = credential;
  }
  async call(name: string, args: object = {}): Promise<string> {
    const r = await fetch("http://127.0.0.1:9787/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.credential}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await r.text();
    if (!r.ok) return `${r.status} ${text}`;
    const json = JSON.parse(
      text.startsWith("{")
        ? text
        : text
            .split("\n")
            .find((l) => l.startsWith("data: "))!
            .slice(6),
    ) as { result: { content: { text: string }[] } };
    return json.result.content[0]!.text;
  }
  submit = async (files: Record<string, string>, note: string, base = ""): Promise<string> => {
    const said = await this.call("submit_package", { files, note, base });
    if (!said.startsWith("{")) throw new Error(said);
    return (JSON.parse(said) as { version: string }).version;
  };
}

export function example(
  name: string,
  change: (manifest: any) => object = (m) => m,
): Record<string, string> {
  const dir = fileURLToPath(new URL(`../../engine/packages/${name}/`, import.meta.url).href);
  const files = Object.fromEntries(
    readdirSync(dir)
      .filter((f) => ["strategy.ts", "manifest.json", "page.html", "samples.json"].includes(f))
      .map((f) => [f, readFileSync(dir + f, "utf8")]),
  );
  return {
    ...files,
    "manifest.json": JSON.stringify(change(JSON.parse(files["manifest.json"]!)), null, 2),
  };
}
