// Who uses it: the owner with a browser and a passkey, a viewer, an agent over MCP.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { CONSOLE, KEYS, SIGN, type Stack } from "./stack.ts";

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
      "--host-resolver-rules=MAP *.sunshine.test 127.0.0.1",
      `--ignore-certificate-errors-spki-list=${s.spki}`,
    ],
  });

export class Person {
  readonly page: Page;
  /** What the browser complained about; a drill ends with none it did not expect. */
  readonly errors: string[] = [];
  private constructor(page: Page) {
    this.page = page;
  }
  static async open(browser: Browser, how: BrowserContextOptions): Promise<Person> {
    const page = await (await browser.newContext({ ...how, locale: "zh-CN" })).newPage();
    const p = new Person(page);
    page.on("pageerror", (e) => p.errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && p.errors.push(m.text()));
    const cdp = await page.context().newCDPSession(page);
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
  tab = (name: string) => this.page.getByRole("tab", { name }).click();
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
  /** Presses a button that asks, and answers the dialog with yes. */
  async confirm(name: string | RegExp, yes: string): Promise<void> {
    await this.press(name);
    await this.page.getByRole("dialog").getByRole("button", { name: yes, exact: true }).click();
  }
  /** The same, and waits until it is done. */
  async done(name: string | RegExp, yes: string): Promise<void> {
    await this.confirm(name, yes);
    await this.page.getByRole("dialog").waitFor({ state: "hidden", timeout: 60_000 });
    await this.page.locator("[data-sonner-toast][data-type=success]").first().waitFor();
  }
  async setUp(s: Stack): Promise<void> {
    await this.go("/");
    await this.page.waitForURL("**/setup**");
    await this.page.getByLabel("设置码").fill(s.setupCode);
    await this.press("创建管理员的通行密钥");
    await this.sees("还没有策略");
    await this.go("/people");
    s.ownerKeys = (await this.page.locator("code").first().textContent())!;
  }
  async addAgent(name: string): Promise<string> {
    await this.go("/people");
    await this.press("添加");
    await this.page.getByLabel("名字").fill(name);
    await this.press("下一步");
    await this.press("确定");
    await this.sees(`${name} 已添加`);
    const secret = (await this.page.getByRole("dialog").locator("code").nth(1).textContent())!;
    await this.press("我已经存好了");
    return secret;
  }
  async approve(version: string, account?: string): Promise<void> {
    await this.go(`/versions/${version}`);
    await this.sees("待审核");
    if (account) {
      await this.page.getByRole("combobox", { name: "交易密钥" }).click();
      await this.page.getByRole("option", { name: account }).click();
    }
    await this.done("批准并切换", "批准");
  }
  /** From the order's page to the signing page. */
  async toSign(id: string): Promise<void> {
    await this.go(`/orders/${id}`);
    await this.link(/签名下单|再签一次/);
    await this.page.waitForURL(`${SIGN}/**`);
  }
  /** Types a key in, as it is or with some of it changed. */
  async fillKey(role: keyof typeof KEYS, name: string, changed: object = {}): Promise<void> {
    await this.go("/keys");
    await this.link("添加密钥");
    await this.page.waitForURL(`${SIGN}/**`);
    await this.tab(role);
    await this.page.getByLabel("名字").fill(name);
    for (const [label, value] of Object.entries({ ...KEYS[role], ...changed }))
      await this.page.getByLabel(label).fill(value as string);
  }
  async addKey(role: keyof typeof KEYS, name: string, changed: object = {}): Promise<void> {
    await this.fillKey(role, name, changed);
    await this.press("加密保存");
    await this.page.waitForURL(`${CONSOLE}/keys`);
    await this.sees(name);
  }
  async sign(id: string): Promise<void> {
    await this.toSign(id);
    await this.press("签名并发送");
    await this.page.waitForURL(`${CONSOLE}/orders/**`);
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
      .filter((f) => /\.(py|json)$/.test(f))
      .map((f) => [f, readFileSync(dir + f, "utf8")]),
  );
  return {
    ...files,
    "manifest.json": JSON.stringify(change(JSON.parse(files["manifest.json"]!)), null, 2),
  };
}
