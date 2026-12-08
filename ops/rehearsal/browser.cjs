// The human's side of the rehearsal, with a virtual platform authenticator standing in for
// the phone. Writes the signer config once the passkey exists, then approves the pending item.
const { chromium } = require("playwright");
const fs = require("node:fs");
const dir = __dirname;
const base = "http://localhost:3210";
const log = (...a) => console.log(new Date().toISOString(), "human", ...a);

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const cdp = await page.context().newCDPSession(page);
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

  await page.goto(`${base}/login`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByLabel("Email").fill("me@example.com");
  await page.getByLabel("Password", { exact: true }).fill("a-long-sim-password");
  await page.locator("form").getByRole("button", { name: "Create account" }).click();
  await page.waitForURL(`${base}/`);
  log("signed up");

  await page.goto(`${base}/passkey`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
  await page.getByRole("button", { name: "Create passkey" }).click();
  const dd = page.locator("dd");
  await dd.nth(1).waitFor();
  const credentialId = (await dd.nth(0).innerText()).trim();
  const publicKeySpki = (await dd.nth(1).innerText()).trim();
  await page.screenshot({ path: `${dir}/1-passkey.png` });
  log("passkey created", credentialId.slice(0, 12));

  fs.writeFileSync(
    `${dir}/passkey.json`,
    JSON.stringify({ credentialId, publicKeySpki, rpId: "localhost", origin: base }),
  );
  log("passkey config written; waiting for the signer config");
  for (let i = 0; i < 120 && !fs.existsSync(`${dir}/signer.json`); i++) await page.waitForTimeout(500);

  await page.goto(`${base}/keys`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
  await page.getByLabel("Strategy", { exact: true }).fill("SmaStrike-001");
  await page.getByLabel("Subaccount", { exact: true }).fill("sma");
  await page.getByLabel("Trade API key", { exact: true }).fill("sim-trade-key");
  await page.getByLabel("Trade secret", { exact: true }).fill("sim-trade-secret");
  await page.getByLabel("Trade passphrase", { exact: true }).fill("sim-trade-pass");
  await page.getByLabel("Read-only API key", { exact: true }).fill("sim-read-key");
  await page.getByLabel("Read-only secret", { exact: true }).fill("sim-read-secret");
  await page.getByLabel("Read-only passphrase", { exact: true }).fill("sim-read-pass");
  await page.screenshot({ path: `${dir}/2-keys-filled.png` });
  await page.getByRole("button", { name: "Encrypt and approve with passkey" }).click();
  await page.getByText(/^Sent as |engine answered|failed|error/i).waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${dir}/3-keys-sent.png` });
  log("keys page says:", await page.locator("p").last().innerText());

  let link = null;
  for (let i = 0; i < 90 && !link; i++) {
    await page.goto(`${base}/`);
    await page.waitForTimeout(2000);
    const a = page.locator('a[href^="/approve/"]');
    if ((await a.count()) > 0) link = await a.first().getAttribute("href");
  }
  if (!link) throw new Error("no pending item appeared");
  await page.screenshot({ path: `${dir}/4-pending.png` });
  log("pending item", link);

  await page.goto(`${base}${link}`);
  const approve = page.getByRole("button", { name: "Approve with passkey" });
  await approve.waitFor();
  for (let i = 0; i < 20 && !(await approve.isEnabled()); i++) await page.waitForTimeout(250);
  await page.screenshot({ path: `${dir}/5-approve.png` });
  await approve.click();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${dir}/6-approved.png` });
  log("approved; page now", page.url());
  await browser.close();
})().catch((e) => {
  console.error("human failed:", e);
  process.exit(1);
});
