// Says everything wrong with the release's settings at once, before anything is deployed. Prints
// names and reasons, never a value.
import { appendFileSync } from "node:fs";

const { env } = process;
const problems: string[] = [];
const need = (name: string): string => {
  const value = (env[name] ?? "").trim();
  if (!value) problems.push(`${name} 没有设置`);
  return value;
};

for (const name of [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "FLY_API_TOKEN",
  "TELEGRAM_TOKEN",
  "TELEGRAM_CHAT",
  "SETUP_CODE",
])
  need(name);
const token = need("ENGINE_TOKEN");
if (token && token.length < 32) problems.push("ENGINE_TOKEN 太短，用 openssl rand -hex 32 生成");
const secret = need("BETTER_AUTH_SECRET");
if (secret && secret.length < 32)
  problems.push("BETTER_AUTH_SECRET 太短，用 openssl rand -base64 32 生成");
const host = need("CONSOLE_HOST");
if (host && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host))
  problems.push("CONSOLE_HOST 要是一个主机名，例如 sunshine.example.com，不带 https://");
const page = need("PAGE_HOST");
if (page && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(page))
  problems.push(
    "PAGE_HOST 要是一个主机名，例如 sunshine-page.<你的名字>.workers.dev，不带 https://",
  );
// Near enough to the list of public suffixes: two names more than the ending the hosts share.
const site = (h: string): string => h.split(".").slice(-2).join(".");
if (page && host && site(page) === site(host) && !page.endsWith(".workers.dev"))
  problems.push("PAGE_HOST 不能和 CONSOLE_HOST 在同一个域名下");

const keys = env.OWNER_KEYS ?? "[]";
const wanted = ["credentialId", "spki"];
try {
  const found: unknown = JSON.parse(keys);
  for (const item of Array.isArray(found) ? found : [found]) {
    // What was set before names were camelCase stays as it is: the engine reads both.
    const { credential_id: older, ...rest } = (item ?? {}) as Record<string, unknown>;
    const o: Record<string, unknown> =
      older === undefined ? rest : { ...rest, credentialId: older };
    if (Object.keys(o).sort().join() !== wanted.join() || !Object.values(o).every(Boolean))
      problems.push(`OWNER_KEYS 要正好有这几项：${wanted.join("、")}`);
  }
} catch {
  problems.push("OWNER_KEYS 不是 JSON");
}
if (keys.includes("\n")) problems.push("OWNER_KEYS 要写在一行里");

for (const p of problems) console.log(`::error::${p}`);
if (problems.length && env.GITHUB_STEP_SUMMARY)
  appendFileSync(
    env.GITHUB_STEP_SUMMARY,
    `## 还没部署：设置不全\n${problems.map((p) => `- ${p}\n`).join("")}`,
  );
process.exitCode = problems.length ? 1 : 0;
