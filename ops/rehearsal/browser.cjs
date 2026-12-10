// The human's side of the rehearsal, with a virtual platform authenticator standing in for
// the phone. Writes the passkey config, enters both keys, then approves the pending order.
// With REHEARSAL_VIDEO=<dir> it records the run, slowed down, with captions and cards that
// show what the other components logged in between.
const { chromium } = require("playwright");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const dir = __dirname;
// REHEARSAL_CONSOLE_URL names a deployed console (workflow CPU test); else wrangler dev's.
const base = process.env.REHEARSAL_CONSOLE_URL || "http://localhost:3210";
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

(async () => {
  const browser = await chromium.launch(video ? { slowMo: 120 } : {});
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(video ? { recordVideo: { dir: video, size: { width: 1280, height: 800 } } } : {}),
  });
  const page = await context.newPage();
  // Against a deployed console, each request that runs the Worker carries a `probe` parameter,
  // by which ops/cloudflare/cpu-report.mjs finds its CPU time in Workers Logs.
  if (process.env.REHEARSAL_CONSOLE_URL) {
    let n = 0;
    const probes = fs.openSync(`${dir}/probes-browser.jsonl`, "a");
    await context.route(`${base}/**`, (route) => {
      const url = new URL(route.request().url());
      if (!/^\/(_serverFn|api)\//.test(url.pathname)) return route.continue();
      const probe = `human-${n++}`;
      url.searchParams.set("probe", probe);
      fs.writeSync(
        probes,
        `${JSON.stringify({ probe, method: route.request().method(), path: url.pathname })}\n`,
      );
      return route.continue({ url: url.toString() });
    });
  }
  page.on("load", () => void showCaption(page));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const authenticator = () =>
    cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
  // The sign-in passkey lives on the laptop. A real browser that holds both passkeys asks
  // which one to use; a virtual one picks by itself, so the laptop leaves once signed in.
  const laptop = await authenticator();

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

  // The link the human opens: the token from ops/enroll/sunshine-enroll.sh, whose hash the
  // workflow Enroll's own step stored for an email on the allow list.
  const enrollLink = fs.readFileSync(`${dir}/enroll-link.txt`, "utf8").trim();
  await go(page, enrollLink, "1. Create the sign-in passkey with a one-time link");
  await page.getByRole("button", { name: "创建通行密钥" }).click();
  await page.waitForURL(`${base}/`);
  await say(page, "Signed in with the new passkey: no approvals waiting yet");
  log("enrolled");

  await go(page, enrollLink, "The same link a second time");
  await page.getByRole("button", { name: "创建通行密钥" }).click();
  await page.getByText("这个链接已失效，请重新生成").waitFor();
  log("link used again: refused");

  await context.clearCookies();
  await go(page, `${base}/`, "Signed out: the console sends the human to sign in");
  await page.waitForURL(`${base}/login`);
  await page.getByRole("button", { name: "用通行密钥登录" }).click();
  await page.waitForURL(`${base}/`);
  log("signed in with the passkey");
  await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: laptop.authenticatorId });
  await authenticator();

  await go(page, `${base}/passkey`, "2. Create the approval passkey (Face ID on the phone)");
  await page.getByRole("button", { name: "创建通行密钥" }).click();
  const dd = page.locator("dd");
  await dd.nth(1).waitFor();
  const credentialId = (await dd.nth(0).innerText()).trim();
  const publicKeySpki = (await dd.nth(1).innerText()).trim();
  await say(page, "Its public key goes into the signer's and the supervisor's config");
  await page.screenshot({ path: `${dir}/1-passkey.png` });
  log("passkey created", credentialId.slice(0, 12));

  fs.writeFileSync(
    `${dir}/passkey.json`,
    JSON.stringify({ credentialId, publicKeySpki, rpId: new URL(base).hostname, origin: base }),
  );
  log("passkey config written; waiting for the signer config");
  for (let i = 0; i < 120 && !fs.existsSync(`${dir}/signer.json`); i++) await page.waitForTimeout(500);
  await page.waitForTimeout(video ? 2500 : 0);
  await card(page, "Deployed: supervisor, control API and signer", [
    ["Supervisor (engine machine)", logLines("supervisor.log", /arb\.supervisor|control API/)],
    ["Signer", logLines("signer.log", /./)],
  ]);

  // The built-in option seller is a template the release ships: a human starts it, on the
  // subaccount that holds its funds, as a submission of its own.
  const hour = `${String(new Date().getUTCHours()).padStart(2, "0")}:00`;
  await go(page, `${base}/strategies`, "3. Start the option seller from its template: no deploy, no agent");
  await type(page.getByLabel("策略 ID", { exact: true }), "SmaStrike-001");
  await type(page.getByLabel("子账户", { exact: true }), "sma");
  // As OKX shows it for the subaccount (fake-okx.mjs).
  await type(page.getByLabel("子账户 UID", { exact: true }), "448801");
  await type(page.getByLabel("检查时间（UTC）", { exact: true }), hour);
  await page.screenshot({ path: `${dir}/2-template.png`, fullPage: true });
  await page.getByRole("button", { name: "提交审核" }).click();
  await page.waitForURL(/\/manifest\//, { timeout: 15000 });
  log("template submitted:", page.url());

  caption = "4. Review the seller's manifest and approve it";
  const sign = page.getByRole("button", { name: "用通行密钥批准并上线" });
  // The supervisor makes the strategy's item key within a few seconds of the submission.
  for (let i = 0; i < 30 && !(await sign.isVisible()); i++) {
    await page.waitForTimeout(2000);
    await page.reload({ waitUntil: "networkidle" });
  }
  await say(page, "4. Review the seller's manifest and approve it");
  await page.screenshot({ path: `${dir}/2-seller-manifest.png`, fullPage: true });
  await sign.click();
  await answer(page).waitFor({ timeout: 15000 });
  log("seller manifest page says:", await answer(page).innerText());
  await page.waitForTimeout(3000);

  await go(page, `${base}/keys/SmaStrike-001`, "5. Enter the seller's two OKX keys, one per slot");
  for (const [slot, prefix] of [["main-trade", "sim-trade"], ["main-read", "sim-read"]]) {
    await type(page.getByLabel(`${slot} · API Key`, { exact: true }), `${prefix}-sma`);
    await type(page.getByLabel(`${slot} · Secret Key`, { exact: true }), `${prefix}-sma-secret`);
    await type(page.getByLabel(`${slot} · Passphrase（口令）`, { exact: true }), `${prefix}-sma-pass`);
  }
  await page.screenshot({ path: `${dir}/2-keys-filled.png` });
  await say(page, "Encrypted in this browser: trade key to the signer, read-only key to the supervisor");
  await page.getByRole("button", { name: "加密并用通行密钥批准" }).click();
  await answer(page).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/3-keys-sent.png` });
  log("seller keys page says:", await answer(page).innerText());
  await page.waitForTimeout(video ? 4000 : 2000);
  await card(page, "Each recipient checked its own key", [
    ["Fake OKX (key permission checks)", logLines("okx.log", /account\/config/)],
    ["Signer", logLines("signer.log", /ALERT|registration/)],
    ["Supervisor", logLines("supervisor.log", /intake|key request|SmaStrike/)],
  ], 6000);

  let link = null;
  caption = "6. The seller's order waits for a human";
  for (let i = 0; i < 150 && !link; i++) {
    await page.goto(`${base}/`);
    await page.waitForTimeout(2000);
    const a = page.locator('a[href^="/approve/"]');
    if ((await a.count()) > 0) link = await a.first().getAttribute("href");
  }
  if (!link) throw new Error("no pending item appeared");
  await say(page, "6. The seller's order waits for a human");
  await page.screenshot({ path: `${dir}/4-pending.png` });
  log("pending item", link);

  // The human takes longer than one of the seller's chaser steps (20 s): the seller must
  // leave its open alone while it waits, so the timing cannot pass this by itself.
  const appeared = Date.now();
  caption = "The human takes longer than one chaser step";
  await showCaption(page);
  while (Date.now() - appeared < 35000) await page.waitForTimeout(1000);
  log("approving the seller's open", Math.round((Date.now() - appeared) / 1000), "s after it appeared");
  await go(page, `${base}${link}`, "7. Check what is being signed");
  const approve = page.getByRole("button", { name: "用通行密钥批准" });
  await approve.waitFor();
  for (let i = 0; i < 20 && !(await approve.isEnabled()); i++) await page.waitForTimeout(250);
  await say(page, "The browser recomputed the order's hash; it matches, so the button is enabled");
  await page.screenshot({ path: `${dir}/5-approve.png` });
  caption = "Approved: the item left the list";
  await approve.click();
  await page.waitForURL(`${base}/`);
  await page.waitForTimeout(1500);
  await showCaption(page);
  await pause(page, 2000);
  await page.screenshot({ path: `${dir}/6-approved.png` });
  log("approved; page now", page.url());
  // A new price waits for the human like the open did: each is approved as it appears.
  const sellerDone = new Set([link]);
  for (let i = 0; i < 60; i++) {
    if (/filled .* on sma\b/.test(fs.readFileSync(`${dir}/okx.log`, "utf8"))) break;
    await page.goto(`${base}/`);
    await page.waitForTimeout(1500);
    const hrefs = await page.locator('a[href^="/approve/"]').evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    const next = hrefs.find((h) => !sellerDone.has(h));
    if (next === undefined) continue;
    sellerDone.add(next);
    await page.goto(`${base}${next}`);
    const again = page.getByRole("button", { name: "用通行密钥批准" });
    await again.waitFor();
    for (let j = 0; j < 20 && !(await again.isEnabled()); j++) await page.waitForTimeout(250);
    await again.click();
    await page.waitForURL(`${base}/`);
    log("approved the seller's new price", next);
  }
  await card(page, "The order went out and came back as receipts", [
    ["Fake OKX", logLines("okx.log", /placed|filled/)],
    ["Supervisor (the seller's warden)", logLines("supervisor.log", /SmaStrike/)],
  ], 6000);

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
      await page.goto(`${base}/`);
      await page.waitForTimeout(1500);
      const hrefs = await page.locator('a[href^="/approve/"]').evaluateAll((as) => as.map((a) => a.getAttribute("href")));
      const href = hrefs.find((h) => !done.has(h));
      if (href === undefined) continue;
      done.add(href);
      await go(page, `${base}${href}`, "An agent strategy's order waits for a human");
      const approve = page.getByRole("button", { name: "用通行密钥批准" });
      await approve.waitFor();
      for (let j = 0; j < 20 && !(await approve.isEnabled()); j++) await page.waitForTimeout(250);
      if (approved === 0) await page.screenshot({ path: `${dir}/10-agent-order.png` });
      await approve.click();
      await page.waitForURL(`${base}/`);
      approved += 1;
      log("approved agent order", href);
    }
    return approved;
  };

  await go(page, `${base}/agents`, "8. Issue a token for an outside agent: read, propose, trade");
  await type(page.getByLabel("名称", { exact: true }), "rehearsal-agent");
  await page.getByRole("checkbox", { name: "下单" }).click();
  await page.getByRole("button", { name: "创建并显示令牌" }).click();
  const token = (await page.getByTestId("token").innerText()).trim();
  await page.screenshot({ path: `${dir}/8-agent-token.png` });
  fs.writeFileSync(`${dir}/agent-token.txt`, token);
  log("agent token issued");

  const proposed = JSON.parse(await waitFile("agent-proposed.json"));
  log("agent proposed", JSON.stringify(proposed));
  const strategies = { hosted: "Agent-Hosted-001", remote: "Agent-Remote-001" };
  for (const kind of ["hosted", "remote"]) {
    await go(page, `${base}/manifest/${proposed[kind]}`, `9. Review the ${kind} strategy and approve it`);
    const sign = page.getByRole("button", { name: "用通行密钥批准并上线" });
    // The supervisor makes the strategy's item key within a few seconds of the proposal.
    for (let i = 0; i < 30 && !(await sign.isVisible()); i++) {
      await page.waitForTimeout(2000);
      await page.reload({ waitUntil: "networkidle" });
    }
    try {
      await sign.waitFor({ timeout: 10000 });
    } catch (e) {
      await page.screenshot({ path: `${dir}/9-manifest-${kind}-failed.png`, fullPage: true });
      log(`${kind} manifest page without its button:`, (await page.locator("main").innerText()).slice(-1200));
      throw e;
    }
    if (kind === "hosted") await page.screenshot({ path: `${dir}/9-manifest.png`, fullPage: true });
    await sign.click();
    await answer(page).waitFor({ timeout: 15000 });
    log(`${kind} manifest page says:`, await answer(page).innerText());
    await page.waitForTimeout(3000);

    const id = strategies[kind];
    await go(page, `${base}/keys/${id}`, `10. Enter the ${kind} strategy's keys, one per slot`);
    const account = `agent${kind}`;
    for (const [slot, prefix] of [["main-trade", "sim-trade"], ["main-read", "sim-read"]]) {
      await type(page.getByLabel(`${slot} · API Key`, { exact: true }), `${prefix}-${account}`);
      await type(page.getByLabel(`${slot} · Secret Key`, { exact: true }), `${prefix}-${account}-secret`);
      await type(page.getByLabel(`${slot} · Passphrase（口令）`, { exact: true }), `${prefix}-${account}-pass`);
    }
    await page.getByRole("button", { name: "加密并用通行密钥批准" }).click();
    await answer(page).waitFor({ timeout: 15000 });
    log(`${kind} keys page says:`, await answer(page).innerText());
  }

  caption = "11. The agent strategies' orders wait for a human";
  const approved = await approveOrders("agent-orders-done");
  log("agent orders approved:", approved);

  await go(page, `${base}/strategies`, "12. Take the seller off: one passkey approval");
  const seller = page.locator("li", { has: page.getByText("SmaStrike-001", { exact: true }) });
  await seller.hover();
  await seller.getByRole("button", { name: "用通行密钥下线" }).click();
  await answer(page).waitFor({ timeout: 15000 });
  await say(page, "The signer revokes its key and cancels its orders; the supervisor stops it");
  await page.waitForTimeout(3000);
  await page.reload({ waitUntil: "networkidle" });
  await page.screenshot({ path: `${dir}/7-off.png`, fullPage: true });
  await card(page, "Taken off", [
    ["Signer", logLines("signer.log", /registration/)],
    ["Supervisor", logLines("supervisor.log", /registration|stopped SmaStrike/)],
  ], 6000);

  // An operator halts a running strategy; only a human's passkey brings it back (#48 A4).
  const halted = "Agent-Hosted-001";
  const mainDb = `${process.env.REHEARSAL_PG}/mainsim`;
  const sql = (q) => execFileSync("psql", ["-tAc", q, mainDb], { encoding: "utf8" }).trim();
  sql(
    `INSERT INTO trading_state (strategy, state, reason) VALUES ('${halted}', 'HALTED', 'rehearsal: halted by an operator') ` +
      "ON CONFLICT (strategy) DO UPDATE SET state = EXCLUDED.state, reason = EXCLUDED.reason",
  );
  await go(page, `${base}/strategies`, "13. A halted strategy comes back only with a passkey");
  const tightened = page.locator("section", { has: page.getByRole("heading", { name: "交易状态" }) });
  const row = tightened.locator("li", { has: page.getByText(halted, { exact: true }) });
  await row.waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/13-halted.png`, fullPage: true });
  await row.hover();
  await row.getByRole("button", { name: "用通行密钥恢复交易" }).click();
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

  await go(page, `${base}/agents`, "14. Revoke the agent's token");
  await page.getByRole("button", { name: "吊销" }).first().click();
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
