"""Says everything wrong with the release's settings at once, before anything is deployed.
Prints names and reasons, never a value."""

import json
import os
import re
import sys

problems = []


def need(name):
    value = os.environ.get(name, "").strip()
    if not value:
        problems.append(f"{name} 没有设置")
    return value


for name in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "FLY_API_TOKEN", "TELEGRAM_TOKEN"):
    need(name)
need("TELEGRAM_CHAT")
for name in ("SETUP_CODE", "ENGINE_TOKEN"):
    if 0 < len(need(name)) < 32:
        problems.append(f"{name} 太短，用 openssl rand -hex 32 生成")

domain = need("RP_ID")
hosts = [need("CONSOLE_HOST"), need("SIGN_HOST")]
if all((domain, *hosts)):
    for name, host in zip(("CONSOLE_HOST", "SIGN_HOST"), hosts, strict=True):
        if not re.fullmatch(r"[a-z0-9.-]+", host) or not host.endswith("." + domain):
            problems.append(f"{name} 要是 {domain} 下面的一个主机名，不带 https://")
    if hosts[0] == hosts[1]:
        problems.append("CONSOLE_HOST 和 SIGN_HOST 不能一样")


def fields(name, value, wanted):
    try:
        found = json.loads(value)
    except ValueError:
        problems.append(f"{name} 不是 JSON")
        return
    for item in found if isinstance(found, list) else [found]:
        if not isinstance(item, dict) or set(item) != wanted or not all(item.values()):
            problems.append(f"{name} 要正好有这几项：{'、'.join(sorted(wanted))}")
    if "\n" in value:
        problems.append(f"{name} 要写在一行里")


if key := need("OKX_READ_KEY"):
    fields("OKX_READ_KEY", key, {"key", "secret", "passphrase"})
fields("OWNER_KEYS", os.environ.get("OWNER_KEYS", "[]"), {"credential_id", "spki"})

try:
    total, order = (float(need(n) or "nan") for n in ("TOTAL_LIMIT_USD", "ORDER_LIMIT_USD"))
    if not 0 < order <= total and order == order and total == total:
        problems.append("ORDER_LIMIT_USD 要大于 0，并且不超过 TOTAL_LIMIT_USD")
except ValueError:
    problems.append("限额要是数字")

for p in problems:
    print(f"::error::{p}")
if problems and (summary := os.environ.get("GITHUB_STEP_SUMMARY")):
    with open(summary, "a", encoding="utf-8") as f:
        f.write("## 还没部署：设置不全\n" + "".join(f"- {p}\n" for p in problems))
sys.exit(bool(problems))
