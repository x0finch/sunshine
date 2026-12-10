#!/usr/bin/env bash
# 生成一个一次性的通行密钥注册链接（docs/v2-setup.md 第 3 节）。只在你自己的电脑上运行；
# 结果只显示在屏幕上，不写任何文件，不联网。只用 openssl、od、base64，bash 3.2 即可。
#
#   bash sunshine-enroll.sh https://控制台地址
#
# 打印三样东西：令牌（只留在你的浏览器里）、令牌的 SHA-256（填进 GitHub 的 Enroll 工作流），
# 以及注册链接。工作流跑完后 30 分钟内打开链接，创建通行密钥。
set -euo pipefail

console="${1:-}"
case "$console" in
  https://* | http://localhost* | http://127.0.0.1*) ;;
  *)
    echo "用法：bash sunshine-enroll.sh https://控制台地址" >&2
    exit 1
    ;;
esac
console="${console%/}"

OPENSSL="${OPENSSL:-openssl}"
token=$("$OPENSSL" rand -hex 32)
# 令牌是 64 个十六进制字符；哈希按这 64 个字符本身计算，和控制台一致。
hash=$(printf %s "$token" | "$OPENSSL" dgst -sha256 -binary | od -An -tx1 | tr -d ' \n')

if [ ${#token} -ne 64 ] || [ ${#hash} -ne 64 ]; then
  echo "生成失败：openssl 的输出不对。" >&2
  exit 1
fi

printf '\n1. 在 GitHub 上运行工作流 Enroll，填：\n'
printf '   email：         你在 ALLOWED_EMAILS 里的邮箱\n'
printf '   token_sha256：  %s\n' "$hash"
printf '\n2. 工作流成功后 30 分钟内，在要放通行密钥的设备上打开：\n'
printf '   %s/enroll#%s\n' "$console" "$token"
printf '\n链接只能用一次。不要把链接发给别人，也不要贴进 GitHub。\n\n'
