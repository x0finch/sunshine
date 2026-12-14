// The human's side of the rehearsal, with a virtual platform authenticator standing in for
// the phone. Writes the passkey config, adds the keys, enables the strategies with them, and
// approves every order with the passkey.
// With REHEARSAL_VIDEO=<dir> it records the run, slowed down, with captions and cards that
// show what the other components logged in between.
const { chromium } = require("playwright");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const dir = __dirname;
const base = "http://localhost:3210";
// What the console calls the seller: the title the template form gives it.
const SELLER = "期权卖方（演练）";
// The orders that wait on the approvals page: a row marked 未处理, not one in its hold.
const WAITING_ORDERS = 'li:has([aria-label="未处理"]) a[href^="/approve/"]';
const video = process.env.REHEARSAL_VIDEO;
const log = (...a) => console.log(new Date().toISOString(), "human", ...a);
const pause = (page, ms) => (video ? page.waitForTimeout(ms) : Promise.resolve());

const escape = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

function logLines(file, pattern, max = 14) {
  let text = "";
  try {
    text = fs.readFileSync(`${dir}/${file}`, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((l) => pattern.test(l))
    .slice(-max)
    .map((l) => l.replace(/^\S+ \S+ (INFO|WARNING|ERROR) /, "").replace(/^\S+Z /, "").slice(0, 150));
}

let caption = "";
async function showCaption(page) {
  if (!video || !caption) return;
  await page
    .evaluate((text) => {
      let el = document.getElementById("rehearsal-caption");
      if (!el) {
        el = document.createElement("div");
        el.id = "rehearsal-caption";
        el.style.cssText =
          "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:99999;" +
          "background:rgba(17,17,17,.88);color:#fff;font:500 15px/1.4 system-ui,sans-serif;" +
          "padding:10px 18px;border-radius:999px;max-width:80%;text-align:center;pointer-events:none";
        document.body.appendChild(el);
      }
      el.textContent = text;
    }, caption)
    .catch(() => {});
}

async function say(page, text) {
  caption = text;
  await showCaption(page);
  await pause(page, 1400);
}

async function go(page, url, text) {
  caption = text;
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
  await showCaption(page);
  await pause(page, 1400);
}

async function card(page, title, sections, ms = 5000) {
  if (!video) return;
  caption = "";
  const body = sections
    .map(
      ([name, lines]) =>
        `<h2>${escape(name)}</h2><pre>${lines.length ? lines.map(escape).join("\n") : "(nothing yet)"}</pre>`,
    )
    .join("");
  await page.setContent(`<!doctype html><html><head><style>
    body{margin:0;padding:40px 56px;background:#0b0b0c;color:#e8e8e8;font:15px/1.5 system-ui,sans-serif}
    h1{font-size:24px;font-weight:600;margin:0 0 6px} p{color:#9a9a9a;margin:0 0 22px}
    h2{font-size:13px;font-weight:600;color:#9a9a9a;text-transform:uppercase;letter-spacing:.06em;margin:20px 0 6px}
    pre{margin:0;padding:12px 16px;background:#161618;border-radius:12px;font:12.5px/1.55 ui-monospace,monospace;
        white-space:pre-wrap;color:#d6f5d6}
  </style></head><body><h1>${escape(title)}</h1><p>What the other components logged</p>${body}</body></html>`);
  await page.waitForTimeout(ms);
}

// What a page shows after sending: the signer's short code marked sent, or the error.
const answer = (page) => page.locator('span:text-is("已发送"), p.text-destructive').first();

async function type(locator, text) {
  if (video) await locator.pressSequentially(text, { delay: 35 });
  else await locator.fill(text);
}

// The key library (#74): one key at a time, trade or read-only. `env` is `sim` for a demo
// trading key or `live` for a live one (fake-okx.mjs); nobody types which: the key's holder
// asks OKX and the page shows what it found. Waits, without reloading, until the page reads
// again by itself and shows the key usable. A key added with no name (`name` null) is shown
// under its note at OKX.
async function addLibraryKey(page, name, role, env, account) {
  await go(page, `${base}/keys`, `Add the ${name} key to the key library`);
  await page.getByRole("button", { name: "添加密钥" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: role === "trade" ? "交易" : "只读", exact: true }).click();
  const prefix = `${env}-${role}-${account}`;
  if (name !== null) await type(dialog.getByLabel("名称（可选）", { exact: true }), name);
  await type(dialog.getByLabel("API Key", { exact: true }), prefix);
  await type(dialog.getByLabel("Secret Key", { exact: true }), `${prefix}-secret`);
  await type(dialog.getByLabel("Passphrase（口令）", { exact: true }), `${prefix}-pass`);
  await dialog.getByRole("button", { name: "用通行密钥保存" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 15000 });
  const shown = name ?? `rehearsal ${account} ${role}`;
  for (let i = 0; i < 45; i++) {
    const row = page.getByRole("row").filter({ hasText: shown }).first();
    if ((await row.count()) > 0 && /可用/.test(await row.innerText())) {
      log(`library key ${shown}:`, (await row.innerText()).replace(/\s+/g, " "));
      return;
    }
    await page.waitForTimeout(2000);
  }
  await page.screenshot({ path: `${dir}/keys-${account}-${role}-failed.png`, fullPage: true });
  throw new Error(`library key ${shown} never became usable without a reload`);
}

// A console-only label, from a ⋯ menu on the key library page: no passkey.
async function rename(page, menu, name) {
  await page.getByRole("button", { name: menu }).click();
  await page.getByRole("menuitem", { name: "重命名" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("名称", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "保存" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 15000 });
}

// On a reviewed version: 启用 opens its enable page, where the environment and the strategy's
// two library keys are chosen and signed once with the passkey (#77).
async function enableWithKeys(page, env, account) {
  const open = page.getByRole("link", { name: "启用", exact: true });
  for (let i = 0; i < 30 && !(await open.isVisible()); i++) {
    await page.waitForTimeout(2000);
    await page.reload({ waitUntil: "networkidle" });
  }
  await open.click();
  await page.waitForURL(/\/manifest\/[0-9a-f]{64}\/enable$/, { timeout: 15000 });
  await page.getByRole("tab", { name: env === "live" ? "实盘" : "模拟盘", exact: true }).click();
  // The trade key by its name; the read-only keys offered are those of its subaccount.
  const choose = async (label, name) => {
    // beUI's select opens from a button that has a listbox popup.
    await page.getByRole("group", { name: label }).locator('[aria-haspopup="listbox"]').click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  await choose("交易密钥", `${account} 交易`);
  await choose("只读密钥", `${account} 只读`);
  const sign = page.getByRole("button", {
    name: env === "live" ? "用通行密钥批准，实盘" : "用通行密钥批准，模拟盘",
  });
  await page.screenshot({ path: `${dir}/enable-${env}-${account}.png` });
  await sign.click();
  // Signed, the page goes back to the version, which follows the signer's hold.
  await page.waitForURL((u) => !u.pathname.endsWith("/enable"), { timeout: 15000 });
  log(`enabled for ${env} with the ${account} keys`);
}

// The approvals inbox as the human sees it, wide and on a phone.
async function inboxShots(page, tab, shot) {
  await page.goto(`${base}/approvals?tab=${tab}`);
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: `${dir}/${shot}.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${dir}/${shot}-phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
}

// A row's secondary actions are in its "⋯" menu; a destructive one asks again in a dialog.
async function rowAction(page, row, item) {
  await page.getByRole("button", { name: `${row} 的操作`, exact: true }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
  return page.getByRole("dialog");
}

// The run board, then one strategy's run page from its row, which shows its name (#72).
async function runBoard(page, strategy, name, shot) {
  await go(page, `${base}/`, "The run board: what runs, what it holds, how near its limits, its heartbeat");
  await page.getByRole("table", { name: "策略" }).waitFor({ timeout: 15000 });
  // Today's change beside 总权益 comes from the hosts' equity snapshots: wait for the first to
  // reach the board, so the shot shows that a host's samples get there end to end.
  const today = page.locator("[data-figure-change]").first();
  // An old figure carries its age after " · "; only the change itself counts here.
  const read = async () => (await today.innerText()).split(" · ")[0].trim();
  let change = await read();
  for (let i = 0; i < 24 && change === "—"; i++) {
    await page.waitForTimeout(5000);
    await page.reload();
    await page.getByRole("table", { name: "策略" }).waitFor({ timeout: 15000 });
    change = await read();
  }
  log(`run board (${shot}) says today's equity change ${change}`);
  if (change === "—") throw new Error("the run board shows no equity change: no snapshot reached it");
  await page.screenshot({ path: `${dir}/${shot}-run-board.png`, fullPage: true });
  await page.getByRole("button", { name, exact: true }).first().click();
  await page.waitForURL(`${base}/run/${strategy}`);
  await say(page, `${strategy}: positions, limits, health and its latest receipts`);
  await page.screenshot({ path: `${dir}/${shot}-run-page.png`, fullPage: true });
  await page.getByRole("link", { name: "全部", exact: true }).click();
  await page.waitForURL(`${base}/run/${strategy}/orders`);
  await say(page, `${strategy}: every order and each step it went through`);
  await page.screenshot({ path: `${dir}/${shot}-orders.png`, fullPage: true });
  await page.goto(`${base}/run/${strategy}`);
  // The same two pages at phone size, then back to the desktop window.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByText("最近订单", { exact: true }).first().waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/${shot}-run-page-phone.png`, fullPage: true });
  await page.goto(`${base}/`);
  // A phone lists the strategies instead of the table (#72 phone 1).
  await page.getByRole("list", { name: "策略" }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/${shot}-run-board-phone.png`, fullPage: true });
  // The phone's bar has three labelled tabs; the other sections and sign-out are under 我.
  await page.getByRole("link", { name: "我", exact: true }).click();
  await page.waitForURL(`${base}/me`);
  await page.getByRole("button", { name: "登出" }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/${shot}-me-phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
}

// Dark mode (#72): the console follows the system's setting. A page is shown dark at desktop and
// phone size, and must switch: the dark class on, its background darker than in light mode, and
// its body text readable on that background (WCAG AA, 4.5:1).
async function darkPass(page, name, shot, ready) {
  const colours = () =>
    page.evaluate(() => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      const rgba = (c) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data];
      };
      const lum = ([r, g, b]) => {
        const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const style = getComputedStyle(document.body);
      const bg = rgba(style.backgroundColor);
      const fg = lum(rgba(style.color));
      const back = lum(bg);
      return {
        dark: document.documentElement.classList.contains("dark"),
        opaque: bg[3] === 255,
        bg: back,
        ratio: (Math.max(back, fg) + 0.05) / (Math.min(back, fg) + 0.05),
      };
    });
  const light = await colours();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.classList.contains("dark"), null, { timeout: 5000 }).catch(() => {});
  const desk = await colours();
  await page.screenshot({ path: `${dir}/${shot}-dark.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await ready();
  const phone = await colours();
  await page.screenshot({ path: `${dir}/${shot}-dark-phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.reload();
  await ready();
  const on = desk.dark && phone.dark;
  const darker = desk.opaque && phone.opaque && desk.bg < light.bg && phone.bg < light.bg;
  const ratio = Math.min(desk.ratio, phone.ratio);
  const readable = on && darker && ratio >= 4.5;
  log(
    `dark mode (#72) ${name}: dark class ${on ? "on" : "OFF"}; background darker: ${darker ? "yes" : "NO"}; ` +
      `text contrast ${ratio.toFixed(1)}:1; readable: ${readable ? "yes" : "NO"}`,
  );
}

(async () => {
  const browser = await chromium.launch(video ? { slowMo: 120 } : {});
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(video ? { recordVideo: { dir: video, size: { width: 1280, height: 800 } } } : {}),
  });
  const page = await context.newPage();
  page.on("load", () => void showCaption(page));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  if (video) {
    await card(
      page,
      "Sunshine v2 — local rehearsal",
      [
        [
          "Setup",
          [
            "Every component runs from its deploy image, each with its own database role.",
            "OKX is a fake; every key is a throwaway made for this run.",
            "The passkey is a virtual authenticator standing in for the phone.",
          ],
        ],
      ],
      4000,
    );
  }

  await go(page, `${base}/login`, "1. A console nobody has set up: create its passkey (Face ID on the phone)");
  await page.getByRole("button", { name: "创建通行密钥" }).click();
  const value = (label) =>
    page.locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("xpath=following-sibling::dd[1]");
  const approval = page.getByTestId("approval-passkey");
  await approval.waitFor();
  const credentialId = (await value("credentialId").innerText()).trim();
  const passkeyValue = (await approval.innerText()).trim();
  await say(page, "The same passkey approves once its value is set on the supervisor and the signer");
  await page.screenshot({ path: `${dir}/1-passkey.png` });
  log("passkey created", credentialId.slice(0, 12));
  fs.writeFileSync(`${dir}/passkey.json`, passkeyValue);

  await page.getByRole("button", { name: "进入控制台" }).click();
  await page.waitForURL(`${base}/`);
  log("signed in with the passkey just registered");

  // Signing out and in again: the session ends and the console now offers sign-in only.
  await page.getByRole("button", { name: "登出" }).click();
  await page.waitForURL(`${base}/login`);
  await page.goto(`${base}/`);
  await page.waitForURL(`${base}/login`);
  log("signed out");
  await go(page, `${base}/login`, "2. Sign in again with the same passkey");
  if ((await page.getByRole("button", { name: "创建通行密钥" }).count()) !== 0) {
    throw new Error("a set-up console still offers to create a passkey");
  }
  await page.getByRole("button", { name: "用通行密钥登录" }).click();
  await page.waitForURL(`${base}/`);
  await say(page, "Signed in: the console opens on the run board, nothing live yet");
  await page.screenshot({ path: `${dir}/1c-run-board-empty.png` });
  log("signed in again");
  log("passkey config written; waiting for the signer config");
  for (let i = 0; i < 120 && !fs.existsSync(`${dir}/signer.json`); i++) await page.waitForTimeout(500);
  await page.waitForTimeout(video ? 2500 : 0);
  await card(page, "Deployed: supervisor, control API and signer", [
    ["Supervisor (engine machine)", logLines("supervisor.log", /arb\.supervisor|control API/)],
    ["Signer", logLines("signer.log", /./)],
  ]);

  // Both verifiers report the passkey they were deployed with; the page says they agree.
  await go(page, `${base}/passkey`, "The passkey page shows what the engine and the signer have");
  for (let i = 0; i < 60; i++) {
    if ((await page.getByText("已设置", { exact: true }).count()) > 0) break;
    await page.waitForTimeout(1000);
    await page.reload();
  }
  await page.getByText("已设置", { exact: true }).waitFor({ timeout: 1000 });
  for (const label of ["引擎", "签名机"]) {
    const shown = (await value(label).innerText()).trim();
    if (shown !== credentialId) throw new Error(`${label} reports ${shown}, not ${credentialId}`);
  }
  await page.screenshot({ path: `${dir}/1b-passkey-set.png` });
  log("both verifiers report the passkey");

  // The built-in option seller is a template the release ships: a human starts it as a
  // submission of its own. The manifest is a name, a title and a description; the template
  // fills in the code (#77).
  await go(page, `${base}/strategies`, "3. Start the option seller from its template: no deploy, no agent");
  await page.getByRole("button", { name: "新建策略", exact: true }).click();
  await type(page.getByLabel("策略 ID", { exact: true }), "SmaStrike-001");
  await page.getByLabel("标题", { exact: true }).fill("");
  await type(page.getByLabel("标题", { exact: true }), SELLER);
  await page.screenshot({ path: `${dir}/2-template.png`, fullPage: true });
  await page.getByRole("button", { name: "提交审核" }).click();
  await page.waitForURL(/\/manifest\//, { timeout: 15000 });
  log("template submitted:", page.url());

  const manifestUrl = page.url();
  caption = "4. Add the seller's two demo keys to the key library, one at a time";
  await addLibraryKey(page, "sma 交易", "trade", "sim", "sma");
  // The read-only key with no name: it shows its note at OKX until the human renames it.
  await addLibraryKey(page, null, "read", "sim", "sma");
  await rename(page, "rehearsal sma read 的操作", "sma 只读");
  await page.getByRole("row").filter({ hasText: "sma 只读" }).first().waitFor({ timeout: 15000 });
  // OKX does not tell a sub-account's own key its name: the human names it here.
  await rename(page, "448801 的操作", "期权卖方子账户");
  const heading = page.getByRole("heading", { name: "期权卖方子账户" });
  await heading.waitFor({ timeout: 15000 });
  log(
    "the seller's sub-account named on the key page:",
    (await heading.locator("..").innerText()).replace(/\s+/g, " "),
  );
  await page.screenshot({ path: `${dir}/3-keys-sent.png`, fullPage: true });
  await go(page, manifestUrl, "5. Review the seller's manifest, enable it for demo with its two keys");
  await page.screenshot({ path: `${dir}/2-seller-manifest.png`, fullPage: true });
  await enableWithKeys(page, "demo", "sma");
  await page.waitForTimeout(video ? 4000 : 3000);
  await card(page, "Each holder checked its own key", [
    ["Fake OKX (key permission checks)", logLines("okx.log", /account\/config/)],
    ["Signer", logLines("signer.log", /ALERT|registration/)],
    ["Supervisor", logLines("supervisor.log", /intake|key request|SmaStrike/)],
  ], 6000);

  // The subaccount already holds the old app's sold put (fake-okx.mjs): on its first start,
  // with empty storage, the seller records it as its own (#77 item 5).
  const mainSql = (q) =>
    execFileSync("psql", ["-tAc", q, `${process.env.REHEARSAL_PG}/mainsim`], { encoding: "utf8" }).trim();
  const itemSql = (q) =>
    execFileSync("psql", ["-tAc", q, `${process.env.REHEARSAL_PG}/itemsim`], { encoding: "utf8" }).trim();
  let book = "";
  for (let i = 0; i < 150 && book === ""; i++) {
    book = mainSql("SELECT value FROM strategy_state WHERE strategy = 'SmaStrike-001' AND key = 'book'");
    if (book === "") await page.waitForTimeout(2000);
  }
  if (book === "") throw new Error("the seller never recorded its book");
  log(`the seller took over the venue's position: book ${book}`);
  await card(page, "6. The seller took over the old app's position", [
    ["Supervisor (the seller's warden)", logLines("supervisor.log", /SmaStrike/)],
  ], 6000);
  await runBoard(page, "SmaStrike-001", SELLER, "6b");

  // ---- Agent strategies: an outside agent proposes over MCP, the human decides. ----------
  const waitFile = async (name, secs = 600) => {
    for (let i = 0; i < secs && !fs.existsSync(`${dir}/${name}`); i++) await page.waitForTimeout(1000);
    if (!fs.existsSync(`${dir}/${name}`)) throw new Error(`no ${name}`);
    return fs.readFileSync(`${dir}/${name}`, "utf8").trim();
  };
  // Every order waiting for a human, approved as it appears, until `doneFile` exists.
  const approveOrders = async (doneFile, secs = 900) => {
    let approved = 0;
    // An approved order stays on the list during its hold; it is approved once.
    const done = new Set();
    for (let i = 0; i < secs / 2 && !fs.existsSync(`${dir}/${doneFile}`); i++) {
      await page.goto(`${base}/approvals?tab=orders`);
      await page.waitForTimeout(1500);
      const hrefs = await page.locator(WAITING_ORDERS).evaluateAll((as) => as.map((a) => a.getAttribute("href")));
      const href = hrefs.find((h) => !done.has(h));
      if (href === undefined) continue;
      done.add(href);
      if (approved === 0) await inboxShots(page, "orders", "10-inbox-orders");
      await go(page, `${base}${href}`, "An agent strategy's order waits for a human");
      const approve = page.getByRole("button", { name: "用通行密钥批准" });
      await approve.waitFor();
      for (let j = 0; j < 20 && !(await approve.isEnabled()); j++) await page.waitForTimeout(250);
      if (approved === 0) {
        await darkPass(page, "approval page", "10-approve", () => approve.waitFor());
        await page.screenshot({ path: `${dir}/10-agent-order.png` });
      }
      await approve.click();
      // Approved, the page counts down the hold, then moves on to what waits next.
      await approve.waitFor({ state: "hidden", timeout: 15000 });
      approved += 1;
      log("approved agent order", href);
    }
    return approved;
  };

  await go(page, `${base}/agents`, "8. Issue a token for an outside agent: read, propose, trade");
  await page.getByRole("button", { name: "新建 Agent", exact: true }).click();
  await type(page.getByLabel("名称", { exact: true }), "rehearsal-agent");
  await page.getByRole("checkbox", { name: "下单" }).click();
  await page.getByRole("button", { name: "创建并显示令牌" }).click();
  const token = (await page.getByTestId("token").innerText()).trim();
  await page.screenshot({ path: `${dir}/8-agent-token.png` });
  await page.getByRole("button", { name: "完成", exact: true }).click();
  fs.writeFileSync(`${dir}/agent-token.txt`, token);
  log("agent token issued");

  const proposed = JSON.parse(await waitFile("agent-proposed.json"));
  log("agent proposed", JSON.stringify(proposed));
  await inboxShots(page, "strategies", "9-inbox-strategies");
  // One deployment runs both: the hosted agent strategy on demo, the remote one on live
  // (against the fake OKX, which tells a live key from a demo one as OKX does).
  const envs = { hosted: "demo", remote: "live" };
  for (const kind of ["hosted", "remote"]) {
    const env = envs[kind];
    const prefix = env === "live" ? "live" : "sim";
    caption = `9. Add the ${kind} strategy's ${env} keys to the key library`;
    await addLibraryKey(page, `agent${kind} 交易`, "trade", prefix, `agent${kind}`);
    await addLibraryKey(page, `agent${kind} 只读`, "read", prefix, `agent${kind}`);
    await go(page, `${base}/manifest/${proposed[kind]}`, `10. Review the ${kind} strategy, enable it for ${env}`);
    if (kind === "hosted") await page.screenshot({ path: `${dir}/9-manifest.png`, fullPage: true });
    try {
      await enableWithKeys(page, env, `agent${kind}`);
    } catch (e) {
      await page.screenshot({ path: `${dir}/9-manifest-${kind}-failed.png`, fullPage: true });
      log(`${kind} manifest page:`, (await page.locator("main").innerText()).slice(-1200));
      throw e;
    }
    await page.waitForTimeout(3000);
  }

  caption = "11. The agent strategies' orders wait for a human";
  const approved = await approveOrders("agent-orders-done");
  log("agent orders approved:", approved);
  await runBoard(page, "Agent-Remote-001", "Rehearsal remote strategy", "11b");

  // ---- A strategy's own pills (#72): pause, resume, undo in the hold, close now. --------
  // Each is signed with the passkey once and held, by the console's estimate, for the hold;
  // the pill counts it down, then waits until the signer and the engine say what became of it.
  const isPaused = (s) => mainSql(`SELECT count(*) FROM strategy_pause WHERE strategy = '${s}'`) !== "0";
  const outcome = () => page.locator('[data-testid="request-outcome"]:visible').first();
  const pillButton = (name) => page.getByRole("button", { name, exact: true });
  // The countdown pill: "<n> s" and 撤销.
  const countdown = () => page.getByRole("button", { name: /撤销/ });
  // Signs one of the pills, with screenshots of its dialog and its countdown named `shot`.
  const signPill = async (pill, sign, shot) => {
    await pillButton(pill).click();
    const dialog = page.getByRole("dialog");
    const button = dialog.getByRole("button", { name: sign });
    await button.waitFor({ timeout: 15000 });
    await pause(page, 1500);
    await page.screenshot({ path: `${dir}/${shot}-dialog.png` });
    await button.click();
    await countdown().waitFor({ timeout: 20000 });
    log(`${pill}: the pill counts down:`, (await countdown().innerText()).replace(/\s+/g, " "));
    await page.screenshot({ path: `${dir}/${shot}-countdown.png` });
  };
  // What the line under the pills says once it starts with `start` and no writer is left waiting.
  const settled = async (start, secs = 90) => {
    let line = "";
    for (let i = 0; i < secs; i++) {
      line = (await outcome().innerText().catch(() => "")).trim();
      if (line.startsWith(start) && !line.includes("等待中")) return line;
      await page.waitForTimeout(1000);
    }
    throw new Error(`the run page never settled "${start}": it says "${line}"`);
  };

  const pausing = "Agent-Hosted-001";
  await go(page, `${base}/run/${pausing}`, "11c. Pause new positions from the strategy's own page");
  await signPill("暂停开仓", "用通行密钥暂停开仓", "11c-pause");
  await say(page, "The pill counts the hold down; undo needs no signature");
  let line = await settled("暂停开仓");
  await pillButton("恢复开仓").waitFor({ timeout: 30000 });
  log(`${pausing} paused from its page: ${line}; strategy_pause row: ${isPaused(pausing)}`);
  await page.screenshot({ path: `${dir}/11c-paused.png`, fullPage: true });

  // The resume, the same way, at phone size: the pills sit above the navigation.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await pillButton("恢复开仓").waitFor({ timeout: 15000 });
  await signPill("恢复开仓", "用通行密钥恢复开仓", "11c-resume-phone");
  line = await settled("恢复开仓");
  await pillButton("暂停开仓").waitFor({ timeout: 30000 });
  log(`${pausing} resumed from its page: ${line}; strategy_pause row: ${isPaused(pausing)}`);
  await page.screenshot({ path: `${dir}/11c-resumed-phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();

  // A pause undone in its hold: nothing changes.
  await pillButton("暂停开仓").waitFor({ timeout: 15000 });
  await signPill("暂停开仓", "用通行密钥暂停开仓", "11d-undo");
  await countdown().click();
  await say(page, "Undone in its hold: the engine never pauses it");
  line = await settled("暂停开仓");
  await pillButton("暂停开仓").waitFor({ timeout: 30000 });
  log(`${pausing} pause undone in its hold: ${line}; strategy_pause row: ${isPaused(pausing)}`);
  await page.screenshot({ path: `${dir}/11d-undone.png`, fullPage: true });

  // ---- The parameter page (#77): a risk-gate limit lowered at once, raised back signed. ----
  // Each limit shows its cap (config/risk.yaml) and the value in force, which the supervisor
  // keeps (strategy_limits) and the engine's risk gate applies. A value below the one in force
  // is stored without a signature and applies at once; raising it back is signed, held by the
  // supervisor with undo, and never goes over the cap.
  const inForceOf = (s, limit) =>
    mainSql(`SELECT value FROM strategy_limits WHERE strategy = '${s}' AND "limit" = '${limit}'`) || "cap";
  const limitOutcome = () => page.locator('[data-testid="limit-outcome"]').first();
  const limitSettled = async (start, secs = 90) => {
    let line = "";
    for (let i = 0; i < secs; i++) {
      line = (await limitOutcome().innerText().catch(() => "")).trim();
      if (line.startsWith(start) && !line.includes("等待中")) return line;
      await page.waitForTimeout(1000);
    }
    throw new Error(`the parameters page never settled "${start}": it says "${line}"`);
  };
  const band = "卖价低于标记价上限";
  const openLimit = async () => {
    await page.getByRole("button", { name: band, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").waitFor({ timeout: 15000 });
    return dialog;
  };
  await go(page, `${base}/run/${pausing}/limits`, "11f. Lower a limit: it applies at once, no signature");
  let dialog = await openLimit();
  await dialog.getByRole("textbox").fill("10");
  await pause(page, 1500);
  await page.screenshot({ path: `${dir}/11f-lower-dialog.png` });
  await dialog.getByRole("button", { name: "下调", exact: true }).click();
  let tuned = await limitSettled(`${band} → 10%`);
  await page.reload();
  log(`${pausing} sell discount lowered from its page: ${tuned}; in force: ${inForceOf(pausing, "max_sell_discount_to_mark")}`);
  await page.screenshot({ path: `${dir}/11f-lowered.png`, fullPage: true });

  // An unsigned raise, as a console that skipped its own check would store it: the supervisor
  // refuses it, and the value in force stays where the lowering put it.
  const unsignedBody = {
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString().replace(/\.\d+Z$/, "Z"),
    limit: "max_sell_discount_to_mark",
    nonce: crypto.randomBytes(16).toString("hex"),
    strategy: pausing,
    type: "limit_change",
    value: "0.15",
    version: 2,
  };
  // Keys in order and no spaces: the canonical form the id is the hash of (RFC 8785).
  const unsignedText = JSON.stringify(unsignedBody);
  const unsignedId = crypto.createHash("sha256").update(unsignedText).digest("hex");
  itemSql(
    "SET ROLE item_console; INSERT INTO limit_changes (id, strategy, body) " +
      `VALUES ('${unsignedId}', '${pausing}', '${unsignedText}'::jsonb)`,
  );
  await say(page, "A raise stored without a signature: the supervisor refuses it");
  tuned = await limitSettled(`${band} → 15%，引擎：已拒绝`);
  await page.reload();
  log(`${pausing} unsigned sell discount raise: ${tuned}; in force: ${inForceOf(pausing, "max_sell_discount_to_mark")}`);
  await page.screenshot({ path: `${dir}/11f-unsigned-refused.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: band, exact: true }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/11f-unsigned-refused-phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();

  await say(page, "Raising it back is signed and held, and never goes over the cap");
  dialog = await openLimit();
  await dialog.getByRole("textbox").fill("20");
  await pause(page, 1500);
  await page.screenshot({ path: `${dir}/11g-raise-dialog.png` });
  await dialog.getByRole("button", { name: "用通行密钥上调" }).click();
  await countdown().waitFor({ timeout: 20000 });
  log(`${band}: the row counts down:`, (await countdown().innerText()).replace(/\s+/g, " "));
  await page.screenshot({ path: `${dir}/11g-countdown.png` });
  tuned = await limitSettled(`${band} → 20%`);
  await page.reload();
  log(`${pausing} sell discount raised back with the passkey: ${tuned}; in force: ${inForceOf(pausing, "max_sell_discount_to_mark")}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: band, exact: true }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/11g-raised-phone.png`, fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });

  // A strategy that still holds a position cannot be taken off (#74): the seller holds the put
  // it took over, so its 下线 is disabled.
  await go(page, `${base}/strategies`, "12. Taking off needs a flat strategy");
  await page.getByRole("button", { name: `${SELLER} 的操作`, exact: true }).click();
  const sellerOff = page.getByRole("menuitem", { name: "下线", exact: true });
  await sellerOff.waitFor({ timeout: 15000 });
  log(`the seller holds a position: its 下线 is ${(await sellerOff.isEnabled()) ? "enabled" : "disabled"}`);
  await page.screenshot({ path: `${dir}/7-off-held.png` });
  await page.keyboard.press("Escape");

  // Close now (#77 item 12), on the position the seller took over: opening is paused and the
  // strategy's closes go out, each an ordinary order the human approves with the passkey.
  const closing = "SmaStrike-001";
  const venueCloses = () =>
    fs.readFileSync(`${dir}/okx.log`, "utf8").split("\n").filter((l) => / placed .* buy .* on sma (demo|live)$/.test(l));
  const before = venueCloses().length;
  await go(page, `${base}/run/${closing}`, "11e. Close now: no new positions, and a close for each one held");
  for (let i = 0; i < 30 && !(await pillButton("立刻平仓").isEnabled()); i++) {
    await page.waitForTimeout(3000);
    await page.reload();
  }
  await signPill("立刻平仓", "用通行密钥确认", "11e-close");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${dir}/11e-close-countdown-phone.png` });
  await page.setViewportSize({ width: 1280, height: 800 });
  line = await settled("平仓", 150);
  // Each close waits on the approvals page like any order.
  const closesSeen = new Set();
  let placed = [];
  for (let i = 0; i < 120 && placed.length === 0; i++) {
    placed = venueCloses().slice(before);
    if (placed.length > 0) break;
    await page.goto(`${base}/approvals?tab=orders`);
    await page.waitForTimeout(1500);
    const hrefs = await page.locator(WAITING_ORDERS).evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    const href = hrefs.find((h) => !closesSeen.has(h));
    if (href === undefined) continue;
    closesSeen.add(href);
    await page.goto(`${base}${href}`);
    const approve = page.getByRole("button", { name: "用通行密钥批准" });
    await approve.waitFor();
    for (let j = 0; j < 20 && !(await approve.isEnabled()); j++) await page.waitForTimeout(250);
    if (closesSeen.size === 1) await page.screenshot({ path: `${dir}/11e-close-approval.png`, fullPage: true });
    await approve.click();
    await approve.waitFor({ state: "hidden", timeout: 15000 });
    log("approved the seller's close", href);
  }
  let filled = 0;
  for (let i = 0; i < 60 && filled === 0; i++) {
    filled = fs.readFileSync(`${dir}/okx.log`, "utf8").split("\n").filter((l) => /filled .* buy .* on sma$/.test(l)).length;
    if (filled === 0) await page.waitForTimeout(1000);
  }
  log(
    `${closing} closed from its page: ${line}; closes at the venue: ${placed.length}; ` +
      `each approved with the passkey: ${closesSeen.size}; filled: ${filled}; ` +
      `strategy_pause row: ${isPaused(closing)}`,
  );
  await page.goto(`${base}/run/${closing}`);
  await pillButton("恢复开仓").waitFor({ timeout: 30000 });
  await page.screenshot({ path: `${dir}/11e-closed.png`, fullPage: true });
  await card(page, "Closed by a human's request, each close approved", [
    ["Fake OKX", logLines("okx.log", /on sma/, 6)],
    ["Signer", logLines("signer.log", /SmaStrike/, 6)],
    ["Supervisor", logLines("supervisor.log", /close|pause/i, 6)],
  ], 6000);

  // The remote strategy, flat since its close, is taken off.
  await go(page, `${base}/strategies`, "12b. Take off a flat strategy: one passkey approval");
  const flat = "Agent-Remote-001";
  let offItem;
  for (let i = 0; i < 40; i++) {
    await page.getByRole("button", { name: "Rehearsal remote strategy 的操作", exact: true }).click();
    offItem = page.getByRole("menuitem", { name: "下线", exact: true });
    await offItem.waitFor({ timeout: 15000 });
    if (await offItem.isEnabled()) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(3000);
    await page.reload({ waitUntil: "networkidle" });
  }
  await offItem.click();
  const off = page.getByRole("dialog");
  await off.getByRole("button", { name: "用通行密钥下线" }).click();
  await answer(page).waitFor({ timeout: 15000 });
  await say(page, "The signer revokes its key and cancels its orders; the supervisor stops it");
  await page.waitForTimeout(3000);
  await page.reload({ waitUntil: "networkidle" });
  await page.screenshot({ path: `${dir}/7-off.png`, fullPage: true });
  log(`${flat} taken off once flat`);
  await card(page, "Taken off", [
    ["Signer", logLines("signer.log", /registration/)],
    ["Supervisor", logLines("supervisor.log", new RegExp(`registration|stopped ${flat}`))],
  ], 6000);

  // An operator halts a running strategy; only a human's passkey brings it back (#48 A4).
  const halted = "Agent-Hosted-001";
  // The console calls it by its newest version's title (mcp_agent.py).
  const haltedName = "Rehearsal hosted strategy";
  const mainDb = `${process.env.REHEARSAL_PG}/mainsim`;
  const sql = (q) => execFileSync("psql", ["-tAc", q, mainDb], { encoding: "utf8" }).trim();
  sql(
    `INSERT INTO trading_state (strategy, state, reason) VALUES ('${halted}', 'HALTED', 'rehearsal: halted by an operator') ` +
      "ON CONFLICT (strategy) DO UPDATE SET state = EXCLUDED.state, reason = EXCLUDED.reason",
  );
  await go(page, `${base}/strategies`, "13. A halted strategy comes back only with a passkey");
  // The tightened states are one stack: focus fans it out, a second activation lists them.
  const stack = page.getByRole("button", { name: /^交易状态/ });
  await stack.getByText(haltedName, { exact: true }).first().waitFor({ state: "attached", timeout: 15000 });
  await page.screenshot({ path: `${dir}/13-halted.png`, fullPage: true });
  await go(page, `${base}/`, "The run board puts the halted strategy first and asks for the human");
  await page.getByText(`${haltedName} 已停止交易`).first().waitFor({ timeout: 15000 });
  await pause(page, 1500);
  await page.screenshot({ path: `${dir}/13-run-board-halted.png`, fullPage: true });
  await page.getByText(`${haltedName} 已停止交易`).first().click();
  await page.waitForURL(`${base}/strategies`);
  await stack.getByText(haltedName, { exact: true }).first().waitFor({ state: "attached", timeout: 15000 });
  await stack.focus();
  await stack.press("Enter");
  const tightened = page.getByRole("dialog");
  const row = tightened.getByRole("listitem").filter({ has: page.getByText(haltedName, { exact: true }) });
  await row.getByRole("button", { name: "恢复交易", exact: true }).click();
  await tightened.getByRole("button", { name: "用通行密钥恢复交易" }).click();
  await answer(page).waitFor({ timeout: 15000 });
  log("resume page says:", await answer(page).innerText());
  await page.screenshot({ path: `${dir}/13-resume-sent.png`, fullPage: true });
  let state = "";
  for (let i = 0; i < 30 && state !== "ACTIVE"; i++) {
    await page.waitForTimeout(1000);
    state = sql(`SELECT state FROM trading_state WHERE strategy = '${halted}'`);
  }
  log(`${halted} after the passkey resume:`, state);
  await card(page, "Resumed", [["Supervisor", logLines("supervisor.log", /resume/)]], 5000);

  // The run board, a run page and its parameters, dark; the approval page was shown dark at step 7.
  await go(page, `${base}/`, "The console in dark mode follows the system's setting");
  // The table on a desktop, the list of strategies on a phone (#72 phone 1).
  const board = () =>
    page.locator('[aria-label="策略"]:visible').first().waitFor({ timeout: 15000 });
  await board();
  await darkPass(page, "run board", "15-run-board", board);
  await page.goto(`${base}/run/${halted}`);
  const runPage = () => page.getByText("最近订单", { exact: true }).first().waitFor({ timeout: 15000 });
  await runPage();
  await darkPass(page, "run page", "15-run-page", runPage);
  await page.goto(`${base}/run/${halted}/limits`);
  const limits = () => page.getByRole("button", { name: band, exact: true }).waitFor({ timeout: 15000 });
  await limits();
  await darkPass(page, "parameters page", "15-limits", limits);

  await go(page, `${base}/agents`, "14. Revoke the agent's token");
  const revoke = await rowAction(page, "rehearsal-agent", "吊销");
  await revoke.getByRole("button", { name: "吊销", exact: true }).click();
  await page.getByText("已吊销", { exact: true }).first().waitFor();
  await page.waitForTimeout(2000);
  fs.writeFileSync(`${dir}/token-revoked`, "yes");
  log("agent token revoked");
  await waitFile("agent-finished", 120);
  fs.writeFileSync(`${dir}/human-done`, "yes");
  for (let i = 0; i < 120 && !fs.existsSync(`${dir}/checks.txt`); i++) await page.waitForTimeout(1000);

  const checks = fs.existsSync(`${dir}/checks.txt`)
    ? fs.readFileSync(`${dir}/checks.txt`, "utf8").trim().split("\n")
    : [];
  await card(page, "Checks after the run", [["Databases and disk", checks]], 7000);

  await context.close();
  await browser.close();
})().catch((e) => {
  console.error("human failed:", e);
  process.exit(1);
});
