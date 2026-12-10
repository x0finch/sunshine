#!/usr/bin/env bash
# 生成 sunshine 三台机器要用的全部密钥（docs/v2-setup.md 第 1 节），按应用分组打印出来。
# 只在你自己的电脑上运行；结果只显示在屏幕上，不写任何文件，不联网。
# 需要 OpenSSL 3（Mac 上先 brew install openssl）。
set -euo pipefail

OPENSSL="${OPENSSL:-openssl}"
if [ -x /opt/homebrew/opt/openssl@3/bin/openssl ]; then OPENSSL=/opt/homebrew/opt/openssl@3/bin/openssl; fi
if [ -x /usr/local/opt/openssl@3/bin/openssl ]; then OPENSSL=/usr/local/opt/openssl@3/bin/openssl; fi

if ! "$OPENSSL" genpkey -algorithm ed25519 >/dev/null 2>&1; then
  echo "你的 openssl 太旧，不支持 ed25519。Mac 上先运行：brew install openssl，再重新运行本脚本。" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"

hex() { od -An -tx1 | tr -d ' \n'; }
b64() { base64 | tr -d '\n'; }

intake() {  # 生成一对收件密钥：私钥、公钥
  "$OPENSSL" ecparam -name prime256v1 -genkey -noout -out "$tmp/$1.pem" 2>/dev/null
  eval "${1}_PRIV=\$(\"\$OPENSSL\" pkcs8 -topk8 -nocrypt -in \"\$tmp/$1.pem\" -outform DER | b64)"
  eval "${1}_PUB=\$(\"\$OPENSSL\" pkey -in \"\$tmp/$1.pem\" -pubout -outform DER | b64)"
}

intake signer
intake engine

"$OPENSSL" genpkey -algorithm ed25519 -out "$tmp/receipt.pem" 2>/dev/null
RECEIPT_SEED=$("$OPENSSL" pkey -in "$tmp/receipt.pem" -outform DER | tail -c 32 | hex)
RECEIPT_PUB=$("$OPENSSL" pkey -in "$tmp/receipt.pem" -pubout -outform DER | tail -c 32 | hex)

SIGNER_MASTER=$("$OPENSSL" rand -hex 32)
ENGINE_MASTER=$("$OPENSSL" rand -hex 32)
AUTH_SECRET=$("$OPENSSL" rand -hex 32)

line() { printf '\n  名称：%s\n  说明：%s\n  值：  %s\n' "$1" "$2" "$3"; }

cat <<EOF

================================================================
 下面每一项：控制台在 Cloudflare 网页上打开 Worker sunshine-console → Settings → Variables and Secrets → 添加（类型选 Secret）；引擎和签名机在 Fly 网页上打开对应应用 → Secrets → 添加，
 "名称"原样填，"值"整段复制。
 全部填完前不要关这个窗口；关了就重新运行，整套重新填。
================================================================

【一】控制台  sunshine-console
EOF
line BETTER_AUTH_SECRET "控制台登录会话密钥" "$AUTH_SECRET"
line SIGNER_INTAKE_PUBLIC_KEY "签名机收件公钥（浏览器用它加密交易密钥）" "$signer_PUB"
line SUPERVISOR_INTAKE_PUBLIC_KEY "引擎收件公钥（浏览器用它加密只读密钥）" "$engine_PUB"
line BETTER_AUTH_URL "控制台网址，自己填" "https://sunshine-console.<你的子域>.workers.dev（或你的域名）"
line ALLOWED_EMAILS "允许登录的邮箱，自己填，多个用逗号隔开" "你的邮箱"

cat <<EOF

【二】引擎  sunshine-engine
EOF
line SUPERVISOR_MASTER_KEY "引擎主密钥（加密保存只读密钥）" "$ENGINE_MASTER"
line SUPERVISOR_INTAKE_KEY "引擎收件私钥（解开浏览器发来的只读密钥）" "$engine_PRIV"
line SIGNER_RECEIPT_PUBLIC_KEY "签名机回执公钥（核对签名机的回执）" "$RECEIPT_PUB"
line APPROVAL_PASSKEY "你的 passkey 信息，控制台上注册后再填" "（之后填）"
line TELEGRAM_BOT_TOKEN "引擎发告警的机器人，沿用现在的" "（沿用现有）"
line TELEGRAM_CHAT_ID "引擎发告警的群，沿用现在的" "（沿用现有）"

cat <<EOF

【三】签名机  sunshine-signer
EOF
line SIGNER_MASTER_KEY "签名机主密钥（加密保存交易密钥）" "$SIGNER_MASTER"
line SIGNER_INTAKE_KEY "签名机收件私钥（解开浏览器发来的交易密钥）" "$signer_PRIV"
line SIGNER_RECEIPT_KEY_SEED "签名机回执签名种子" "$RECEIPT_SEED"
line SIGNER_TELEGRAM_TOKEN "签名机专用机器人令牌，@BotFather 新建后填" "（之后填）"
line SIGNER_TELEGRAM_CHAT_ID "签名机机器人所在的群 id" "（之后填）"
line SIGNER_TELEGRAM_USER_ID "你自己的 Telegram 用户 id" "（之后填）"

cat <<EOF

数据库地址不用填：第一次跑 Release 时会自动生成并填好。
================================================================
EOF
