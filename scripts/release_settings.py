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
host = need("CONSOLE_HOST")
if domain and host:
    under = host == domain or host.endswith("." + domain)
    if not re.fullmatch(r"[a-z0-9.-]+", host) or not under:
        problems.append(f"CONSOLE_HOST 要是 {domain} 或它下面的一个主机名，不带 https://")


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


fields("OWNER_KEYS", os.environ.get("OWNER_KEYS", "[]"), {"credential_id", "spki"})

for p in problems:
    print(f"::error::{p}")
if problems and (summary := os.environ.get("GITHUB_STEP_SUMMARY")):
    with open(summary, "a", encoding="utf-8") as f:
        f.write("## 还没部署：设置不全\n" + "".join(f"- {p}\n" for p in problems))
sys.exit(bool(problems))
