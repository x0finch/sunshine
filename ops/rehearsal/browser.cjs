// The human's side of the rehearsal, with a virtual platform authenticator standing in for
// the phone. Writes the passkey config, enters both keys, then approves the pending order.
// With REHEARSAL_VIDEO=<dir> it records the run, slowed down, with captions and cards that
// show what the other components logged in between.
const { chromium } = require("playwright");
const fs = require("node:fs");
const dir = __dirname;
const base = "http://localhost:3210";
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

  await go(page, `${base}/login`, "1. Sign up on the console (the email is on the allow list)");
  await page.getByRole("button", { name: "Create account" }).click();
  await type(page.getByLabel("Email"), "me@example.com");
  await type(page.getByLabel("Password", { exact: true }), "a-long-sim-password");
  await page.locator("form").getByRole("button", { name: "Create account" }).click();
  await page.waitForURL(`${base}/`);
  await say(page, "Signed in: no approvals waiting yet");
  log("signed up");

  await go(page, `${base}/passkey`, "2. Create the approval passkey (Face ID on the phone)");
  await page.getByRole("button", { name: "Create passkey" }).click();
  const dd = page.locator("dd");
  await dd.nth(1).waitFor();
  const credentialId = (await dd.nth(0).innerText()).trim();
  const publicKeySpki = (await dd.nth(1).innerText()).trim();
  await say(page, "Its public key goes into the signer's and the supervisor's config");
  await page.screenshot({ path: `${dir}/1-passkey.png` });
  log("passkey created", credentialId.slice(0, 12));

  fs.writeFileSync(
    `${dir}/passkey.json`,
    JSON.stringify({ credentialId, publicKeySpki, rpId: "localhost", origin: base }),
  );
  log("passkey config written; waiting for the signer config");
  for (let i = 0; i < 120 && !fs.existsSync(`${dir}/signer.json`); i++) await page.waitForTimeout(500);
  await page.waitForTimeout(video ? 2500 : 0);
  await card(page, "Deployed: supervisor, control API and signer", [
    ["Supervisor (engine machine)", logLines("supervisor.log", /arb\.supervisor|control API/)],
    ["Signer", logLines("signer.log", /./)],
  ]);

  await go(page, `${base}/strategies`, "3. Add a strategy from the console: no deploy, no config file");
  await type(page.getByLabel("Strategy id", { exact: true }), "SmaStrike-001");
  await type(page.getByLabel("Subaccount", { exact: true }), "sma");
  await page.getByRole("button", { name: "Save" }).click();
  const putLive = page.getByRole("button", { name: "Put live with passkey" });
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(1000);
    await page.reload({ waitUntil: "networkidle" });
    if ((await putLive.count()) > 0 && (await putLive.isEnabled())) break;
  }
  await say(page, "Saved; the supervisor made its item key. It is off until approved");
  await page.screenshot({ path: `${dir}/2-strategy-added.png` });
  log("strategy added");

  await go(page, `${base}/keys`, "4. Enter the strategy's two OKX keys; check the recipients' fingerprints");
  await type(page.getByLabel("Strategy", { exact: true }), "SmaStrike-001");
  await type(page.getByLabel("Subaccount", { exact: true }), "sma");
  await type(page.getByLabel("Trade API key", { exact: true }), "sim-trade-key");
  await type(page.getByLabel("Trade secret", { exact: true }), "sim-trade-secret");
  await type(page.getByLabel("Trade passphrase", { exact: true }), "sim-trade-pass");
  await type(page.getByLabel("Read-only API key", { exact: true }), "sim-read-key");
  await type(page.getByLabel("Read-only secret", { exact: true }), "sim-read-secret");
  await type(page.getByLabel("Read-only passphrase", { exact: true }), "sim-read-pass");
  await page.screenshot({ path: `${dir}/2-keys-filled.png` });
  await say(page, "Encrypted in this browser: trade key to the signer, read-only key to the supervisor");
  await page.getByRole("button", { name: "Encrypt and approve with passkey" }).click();
  await page.getByText(/^Sent as |engine answered|failed|error/i).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/3-keys-sent.png` });
  await say(page, "Only ciphertext left the browser, signed with the passkey");
  log("keys page says:", await page.locator("p").last().innerText());

  await page.waitForTimeout(video ? 4000 : 2000);
  await card(page, "Each recipient checked its own key", [
    ["Fake OKX (key permission checks)", logLines("okx.log", /account\/config/)],
    ["Signer", logLines("signer.log", /ALERT/)],
    ["Supervisor", logLines("supervisor.log", /intake|key request/)],
  ], 6000);

  await go(page, `${base}/strategies`, "5. Put the strategy live: one passkey approval, no redeploy");
  await page.getByRole("button", { name: "Put live with passkey" }).click();
  await page.getByText(/^Sent as |engine answered|failed|error/i).waitFor({ timeout: 15000 });
  log("strategies page says:", await page.getByText(/^Sent as |engine answered|failed|error/i).innerText());
  await say(page, "The signer verifies the passkey itself, then trusts the item key in it");
  await page.waitForTimeout(video ? 5000 : 4000);
  await page.reload({ waitUntil: "networkidle" });
  await page.screenshot({ path: `${dir}/3-live.png` });
  await card(page, "Registered and started, each after its own passkey check", [
    ["Signer", logLines("signer.log", /registration/)],
    ["Supervisor and the strategy process it started", logLines("supervisor.log", /registration|started SmaStrike|engine (child|submitted)/)],
  ], 7000);

  let link = null;
  caption = "6. The strategy's order waits for a human";
  for (let i = 0; i < 90 && !link; i++) {
    await page.goto(`${base}/`);
    await page.waitForTimeout(2000);
    const a = page.locator('a[href^="/approve/"]');
    if ((await a.count()) > 0) link = await a.first().getAttribute("href");
  }
  if (!link) throw new Error("no pending item appeared");
  await say(page, "6. The strategy's order waits for a human");
  await page.screenshot({ path: `${dir}/4-pending.png` });
  log("pending item", link);

  await go(page, `${base}${link}`, "7. Check what is being signed");
  const approve = page.getByRole("button", { name: "Approve with passkey" });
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

  for (let i = 0; i < 60; i++) {
    if (/item filled/.test(fs.readFileSync(`${dir}/supervisor.log`, "utf8"))) break;
    await page.waitForTimeout(1000);
  }
  await card(page, "The order went out and came back as receipts", [
    ["Fake OKX", logLines("okx.log", /placed|filled/)],
    ["Engine (strategy process)", logLines("supervisor.log", /engine (submitted|cycle|item filled)/)],
  ], 6000);

  await go(page, `${base}/strategies`, "8. Take the strategy off: one passkey approval");
  await page.getByRole("button", { name: "Take off with passkey" }).click();
  await page.getByText(/^Sent as |engine answered|failed|error/i).waitFor({ timeout: 15000 });
  await say(page, "The signer revokes its key and cancels its orders; the supervisor stops it");
  for (let i = 0; i < 30 && !fs.existsSync(`${dir}/checks.txt`); i++) await page.waitForTimeout(1000);
  await page.reload({ waitUntil: "networkidle" });
  await page.screenshot({ path: `${dir}/7-off.png` });
  await card(page, "Taken off", [
    ["Signer", logLines("signer.log", /registration/)],
    ["Supervisor", logLines("supervisor.log", /registration|stopped SmaStrike/)],
  ], 6000);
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
